import {
    type AppStoreApp,
    downloadDailySales,
    getTestNotificationAttempts,
    listApps,
    requestTestNotification,
    type SalesRow,
    undeliveredNotifications,
} from '../apple.ts'
import { type CheckOptions, defineCheck } from '../definitions.ts'
import { type Duration, durationMs } from '../duration.ts'
import { importExchangeRates } from '../spend.ts'
import type { CheckComponent, CheckKind, CheckOutcome } from './types.ts'

const DAY = 86_400_000

/** Normalizes a URL for comparison: lowercase host, no trailing slash, no query. */
function normalizeUrl(url: string) {
    try {
        const parsed = new URL(url)
        return `${parsed.protocol}//${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/, '')}`
    } catch {
        return url.trim()
    }
}

/** Where an app's notifications go: the monitored receiver, somewhere else, or nowhere. */
type NotificationTarget = 'receiver' | 'other' | 'none'

/**
 * How `app_store_apps` stores a target. The schema (migration 0003) predates configurable
 * receivers and calls the receiver 'payment-backend' (and its flag `expects_payment_backend`);
 * both mean "the configured receiver", whatever it's called.
 */
const STORED_TARGET: Record<NotificationTarget, string> = {
    receiver: 'payment-backend',
    other: 'other',
    none: 'none',
}

function targetOf(
    app: AppStoreApp,
    notificationUrl: string,
): NotificationTarget {
    if (!app.notificationUrl) return 'none'
    return normalizeUrl(app.notificationUrl) === normalizeUrl(notificationUrl)
        ? 'receiver'
        : 'other'
}

/** Apps whose App Store Server Notifications currently go to `notificationUrl`. */
async function appsSendingTo(
    env: Env,
    notificationUrl: string,
    signal: AbortSignal,
) {
    const apps = await listApps(env, signal)
    return apps.filter(app => targetOf(app, notificationUrl) === 'receiver')
}

/** How messages name the service at the notification URL: `receiver`, or the URL's host. */
export function receiverName(params: {
    notificationUrl: string
    receiver?: string
}) {
    if (params.receiver) return params.receiver
    try {
        return new URL(params.notificationUrl).host
    } catch {
        return params.notificationUrl
    }
}

/** The shared `receiver` option, documented once. */
type ReceiverParams = {
    /** Where App Store Server Notifications should go: the monitored service's route. */
    notificationUrl: string
    /** The service's name in messages, such as `billing`; defaults to the URL's host. */
    receiver?: string
}

function describe(error: unknown) {
    return error instanceof Error ? error.message : String(error)
}

const utcDate = (ms: number) => new Date(ms).toISOString().slice(0, 10)

// Sales reports

export type SalesReportParams = {
    /**
     * How far back to keep the reports filled in. A year, so yearly subscriptions bought
     * months ago still count towards today's proceeds.
     */
    backfillDays: number
    /**
     * Reports downloaded at the same time. Apple serves one day per request, so the first run's
     * year of backfill is 365 downloads; a few in parallel finish that in one run.
     */
    concurrency: number
    /** The check fails when the newest imported report is older than this many days. */
    maxAgeDays: number
    /**
     * The check fails when no imported day had any sales for this many days. Apple answers
     * "no report" both for unpublished days and for days without sales, so a long run of
     * empty days across all apps most likely means the reports stopped, not the sales.
     */
    maxDaysWithoutSales: number
}

/** Rows that share a key are added up, so each product, kind of sale, and currency is one row. */
function aggregate(rows: SalesRow[]) {
    const totals = new Map<string, SalesRow>()
    for (const row of rows) {
        const key = [
            row.parentSku,
            row.productSku,
            row.productType,
            row.subscription,
            row.period,
            row.currency,
        ].join('\u0000')
        const total = totals.get(key)
        if (total) {
            total.units += row.units
            total.proceeds =
                Math.round((total.proceeds + row.proceeds) * 1e6) / 1e6
        } else {
            totals.set(key, { ...row })
        }
    }
    return [...totals.values()]
}

/**
 * Imports Apple's daily summary sales reports into D1, filling in any missing days. A day's
 * report appears the day after; a missing report for a day older than three days means the
 * day had no sales. Fails when imports fall behind, so proceeds-based checks never run on
 * stale data unnoticed.
 */
export const salesReportsKind: CheckKind<SalesReportParams> = {
    integrations: ['appStore'],
    async run(params, { env, signal, now }) {
        const today = Date.UTC(
            new Date(now).getUTCFullYear(),
            new Date(now).getUTCMonth(),
            new Date(now).getUTCDate(),
        )
        const { results: importedRows } = await env.DB.prepare(
            'SELECT date FROM app_store_sales_days ORDER BY date DESC',
        ).all<{ date: string }>()
        const imported = new Set(importedRows.map(row => row.date))

        // Exchange rates for converting proceeds; a failure only means older rates are used.
        try {
            await importExchangeRates(env, now, signal)
        } catch (error) {
            console.error('Importing exchange rates failed', error)
        }

        // Missing days, newest first, so recent data comes in first if a run is cut short.
        const missing = Array.from({ length: params.backfillDays }, (_, i) =>
            utcDate(today - (i + 1) * DAY),
        ).filter(day => !imported.has(day))
        let importedNow = 0
        const importDay = async (date: string) => {
            const rows = await downloadDailySales(env, date, signal)
            const ageDays = (today - Date.parse(date)) / DAY
            if (rows === null && ageDays < 3) return // not published yet
            const totals = aggregate(rows ?? [])
            await env.DB.batch([
                env.DB.prepare(
                    'DELETE FROM app_store_sales WHERE date = ?',
                ).bind(date),
                ...totals.map(row =>
                    env.DB.prepare(
                        `INSERT INTO app_store_sales (date, parent_sku, product_sku, product_type, subscription, period, currency, units, proceeds)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    ).bind(
                        date,
                        row.parentSku,
                        row.productSku,
                        row.productType,
                        row.subscription,
                        row.period,
                        row.currency,
                        row.units,
                        row.proceeds,
                    ),
                ),
                env.DB.prepare(
                    'INSERT OR REPLACE INTO app_store_sales_days (date, imported_at, rows) VALUES (?, ?, ?)',
                ).bind(date, now, totals.length),
            ])
            imported.add(date)
            importedNow++
        }
        // A few workers take the next missing day until none are left. After a failure they stop
        // taking new days; days already imported stay, and the next run continues from there.
        let next = 0
        let failure: { error: unknown } | undefined
        await Promise.all(
            Array.from({ length: params.concurrency }, async () => {
                while (!failure && next < missing.length) {
                    const date = missing[next++] as string
                    try {
                        await importDay(date)
                    } catch (error) {
                        failure ??= { error }
                    }
                }
            }),
        )
        if (failure) throw failure.error

        const newest = [...imported].sort().at(-1)
        if (!newest) {
            return { status: 'fail', message: 'No sales report imported yet' }
        }
        const lastSales = await env.DB.prepare(
            'SELECT MAX(date) AS date FROM app_store_sales_days WHERE rows > 0',
        ).first<{ date: string | null }>()
        const ageDays = Math.round((today - Date.parse(newest)) / DAY)
        const metrics = {
            importedDays: importedNow,
            newestReportAgeDays: ageDays,
        }
        if (ageDays > params.maxAgeDays) {
            return {
                status: 'fail',
                message: `Newest sales report is from ${newest}, more than ${params.maxAgeDays} days ago`,
                metrics,
            }
        }
        const salesAgeDays = lastSales?.date
            ? Math.round((today - Date.parse(lastSales.date)) / DAY)
            : Number.POSITIVE_INFINITY
        if (salesAgeDays > params.maxDaysWithoutSales) {
            return {
                status: 'fail',
                message: lastSales?.date
                    ? `No sales in any report since ${lastSales.date}`
                    : 'No sales in any imported report',
                metrics,
            }
        }
        return {
            status: 'pass',
            message: `Sales imported through ${newest}`,
            metrics,
        }
    },
}

export function appStoreSalesReports(
    id: string,
    options: Partial<SalesReportParams> & CheckOptions,
) {
    const {
        backfillDays = 365,
        concurrency = 5,
        maxAgeDays = 3,
        maxDaysWithoutSales = 5,
        ...check
    } = options
    return defineCheck(
        id,
        'appStoreSalesReports',
        { backfillDays, concurrency, maxAgeDays, maxDaysWithoutSales },
        check,
    )
}

// Notification setup

export type NotificationSetupParams = ReceiverParams & {
    /** Bundle IDs that are deliberately left out of the setup check. */
    ignoreApps: string[]
    /** An app that sold subscriptions within this many days needs a notification URL. */
    subscriptionWindowDays: number
}

/**
 * Discovers which apps send App Store Server Notifications to the receiver, and remembers
 * them. Fails when a remembered app stops sending there, or when an app that sells
 * subscriptions has no notification URL at all, so nobody has to keep a list by hand.
 * Apps that send their notifications elsewhere (such as RevenueCat) count as set up.
 *
 * Metrics: `misconfigured` (apps with one of those problems) and `unreadable` (1 when the apps
 * couldn't be listed). Both fail the check; rules should alert on `misconfigured` and treat
 * `unreadable` as Apple being down, not as a setup problem.
 */
export const notificationSetupKind: CheckKind<NotificationSetupParams> = {
    integrations: ['appStore'],
    async run(params, { env, signal, now }) {
        let apps: AppStoreApp[]
        try {
            apps = await listApps(env, signal)
        } catch (error) {
            return {
                status: 'fail',
                message: describe(error),
                metrics: { misconfigured: 0, unreadable: 1 },
            }
        }
        const ignored = new Set(params.ignoreApps)

        const [{ results: known }, { results: sellers }] = await Promise.all([
            env.DB.prepare(
                'SELECT bundle_id, expects_payment_backend FROM app_store_apps',
            ).all<{
                bundle_id: string
                expects_payment_backend: number
            }>(),
            env.DB.prepare(
                "SELECT DISTINCT parent_sku FROM app_store_sales WHERE subscription != '' AND date >= ?",
            )
                .bind(utcDate(now - params.subscriptionWindowDays * DAY))
                .all<{ parent_sku: string }>(),
        ])
        const expected = new Set(
            known
                .filter(row => row.expects_payment_backend)
                .map(row => row.bundle_id),
        )
        const sellsSubscriptions = new Set(sellers.map(row => row.parent_sku))

        const components: CheckComponent[] = []
        const problems: string[] = []
        const statements: D1PreparedStatement[] = []

        for (const app of apps) {
            const target = targetOf(app, params.notificationUrl)
            const expects = expected.has(app.bundleId) || target === 'receiver'
            statements.push(
                env.DB.prepare(
                    `INSERT INTO app_store_apps (bundle_id, apple_id, sku, name, notification_target, expects_payment_backend, first_seen_at, last_seen_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT (bundle_id) DO UPDATE SET
                        apple_id = excluded.apple_id, sku = excluded.sku, name = excluded.name,
                        notification_target = excluded.notification_target,
                        expects_payment_backend = excluded.expects_payment_backend,
                        last_seen_at = excluded.last_seen_at`,
                ).bind(
                    app.bundleId,
                    app.appleId,
                    app.sku,
                    app.name,
                    STORED_TARGET[target],
                    expects ? 1 : 0,
                    now,
                    now,
                ),
            )
            if (ignored.has(app.bundleId)) continue

            if (target === 'receiver') {
                components.push({ name: app.name, status: 'pass' })
            } else if (expected.has(app.bundleId)) {
                const problem = `${app.name} no longer sends notifications to ${receiverName(params)}`
                problems.push(problem)
                components.push({
                    name: app.name,
                    status: 'fail',
                    message: 'Notifications go elsewhere',
                })
            } else if (target === 'none' && sellsSubscriptions.has(app.sku)) {
                const problem = `${app.name} sells subscriptions but has no App Store notification URL`
                problems.push(problem)
                components.push({
                    name: app.name,
                    status: 'fail',
                    message: 'No notification URL',
                })
            }
        }
        if (statements.length > 0) await env.DB.batch(statements)

        const sending = components.filter(
            component => component.status === 'pass',
        ).length
        const metrics = { misconfigured: problems.length, unreadable: 0 }
        if (problems.length > 0) {
            return {
                status: 'fail',
                message: problems.join('; '),
                components,
                metrics,
            }
        }
        return {
            status: 'pass',
            message: `${sending} ${sending === 1 ? 'app sends' : 'apps send'} notifications to ${receiverName(params)}`,
            components,
            metrics,
        }
    },
}

export function appStoreNotificationSetup(
    id: string,
    options: Pick<NotificationSetupParams, 'notificationUrl'> &
        Partial<Omit<NotificationSetupParams, 'notificationUrl'>> &
        CheckOptions,
) {
    const {
        notificationUrl,
        receiver,
        ignoreApps = [],
        subscriptionWindowDays = 30,
        ...check
    } = options
    return defineCheck(
        id,
        'appStoreNotificationSetup',
        {
            notificationUrl,
            ...(receiver !== undefined && { receiver }),
            ignoreApps,
            subscriptionWindowDays,
        },
        check,
    )
}

// Test notifications

export type TestNotificationParams = ReceiverParams & {
    /** How long to wait for Apple's first delivery attempt. */
    waitSeconds: number
    /** How often to ask Apple whether it has attempted delivery yet. */
    pollSeconds: number
}

const sleep = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, ms)
        signal.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(signal.reason)
        })
    })

/** How one app's test went: delivered, failed at the receiver, or Apple couldn't tell us. */
type TestResult = CheckComponent & {
    result: 'delivered' | 'failed' | 'unreadable'
}

/**
 * Asks Apple to send a TEST notification for every app that sends to the receiver, and
 * checks that Apple's first delivery attempt succeeded. The receiver should verify TEST
 * notifications and then ignores them, so nothing is written.
 *
 * Metrics: `failed` (apps whose first delivery attempt failed, or 1 when no app sends to
 * the receiver at all) and `unreadable` (apps whose test couldn't be requested or checked,
 * or that Apple made no attempt for in time, or 1 when the apps couldn't be listed). Only
 * `failed` says something about the receiver: when the receiver is down, Apple still
 * attempts the delivery and reports how it failed. `unreadable` means Apple's own API or queue
 * is stuck.
 */
export const testNotificationsKind: CheckKind<TestNotificationParams> = {
    integrations: ['appStore'],
    async run(params, { env, signal }) {
        let apps: AppStoreApp[]
        try {
            apps = await appsSendingTo(env, params.notificationUrl, signal)
        } catch (error) {
            return {
                status: 'fail',
                message: describe(error),
                metrics: { failed: 0, unreadable: 1 },
            }
        }
        if (apps.length === 0) {
            return {
                status: 'fail',
                message: `No app sends notifications to ${receiverName(params)}`,
                metrics: { failed: 1, unreadable: 0 },
            }
        }

        const results = await Promise.all(
            apps.map(async (app): Promise<TestResult> => {
                try {
                    const token = await requestTestNotification(
                        env,
                        app.bundleId,
                        signal,
                    )
                    const started = Date.now()
                    const deadline = started + params.waitSeconds * 1000
                    while (Date.now() < deadline) {
                        await sleep(params.pollSeconds * 1000, signal)
                        const attempts = await getTestNotificationAttempts(
                            env,
                            app.bundleId,
                            token,
                            signal,
                        )
                        const first = attempts[0]
                        if (!first) continue
                        return first.sendAttemptResult === 'SUCCESS'
                            ? {
                                  name: app.name,
                                  status: 'pass',
                                  result: 'delivered',
                              }
                            : {
                                  name: app.name,
                                  status: 'fail',
                                  message: `Delivery failed: ${first.sendAttemptResult}`,
                                  result: 'failed',
                              }
                    }
                    return {
                        name: app.name,
                        status: 'fail',
                        message: 'Apple made no delivery attempt in time',
                        result: 'unreadable',
                    }
                } catch (error) {
                    return {
                        name: app.name,
                        status: 'fail',
                        message: describe(error),
                        result: 'unreadable',
                    }
                }
            }),
        )

        const count = (result: TestResult['result']) =>
            results.filter(test => test.result === result).length
        const metrics = {
            failed: count('failed'),
            unreadable: count('unreadable'),
        }
        const components = results.map(
            ({ result: _, ...component }): CheckComponent => component,
        )
        const failing = components.filter(
            component => component.status === 'fail',
        )
        if (failing.length > 0) {
            return {
                status: 'fail',
                message: failing
                    .map(component => `${component.name}: ${component.message}`)
                    .join('; '),
                components,
                metrics,
            }
        }
        return {
            status: 'pass',
            message:
                apps.length === 1
                    ? 'Test notification delivered'
                    : `All ${apps.length} test notifications delivered`,
            components,
            metrics,
        }
    },
}

export function appStoreTestNotifications(
    id: string,
    options: Pick<TestNotificationParams, 'notificationUrl'> &
        Partial<TestNotificationParams> &
        CheckOptions,
) {
    const {
        notificationUrl,
        receiver,
        waitSeconds = 60,
        pollSeconds = 5,
        ...check
    } = options
    return defineCheck(
        id,
        'appStoreTestNotifications',
        {
            notificationUrl,
            ...(receiver !== undefined && { receiver }),
            waitSeconds,
            pollSeconds,
        },
        check,
    )
}

// Undelivered notifications

export type UndeliveredNotificationParams = ReceiverParams & {
    /** How far back to look for notifications that haven't been delivered yet. */
    within: Duration
    /** Notifications count as failing after this many failed attempts. Apple retries on its own. */
    minFailedAttempts: number
}

/**
 * Looks for real notifications Apple couldn't deliver to the receiver. A notification that
 * failed once and is waiting for Apple's retry is reported but doesn't fail the check; one
 * that failed `minFailedAttempts` times does.
 *
 * Metrics: `undelivered` (notifications that failed `minFailedAttempts` times, across apps) and
 * `unreadable` (apps whose history couldn't be read, or 1 when the apps couldn't be listed).
 * Both fail the check, but they mean different things: rules should alert on `undelivered`,
 * and only on a lasting `unreadable`, since Apple's API is sometimes slow or down for a while.
 */
export const undeliveredNotificationsKind: CheckKind<UndeliveredNotificationParams> =
    {
        integrations: ['appStore'],
        async run(params, { env, signal, now }) {
            let apps: AppStoreApp[]
            try {
                apps = await appsSendingTo(env, params.notificationUrl, signal)
            } catch (error) {
                return {
                    status: 'fail',
                    message: describe(error),
                    metrics: { undelivered: 0, unreadable: 1 },
                }
            }
            const since = now - durationMs(params.within)

            let undelivered = 0
            let unreadable = 0
            const components = await Promise.all(
                apps.map(async (app): Promise<CheckComponent> => {
                    let pending: Awaited<
                        ReturnType<typeof undeliveredNotifications>
                    >
                    try {
                        pending = await undeliveredNotifications(
                            env,
                            app.bundleId,
                            since,
                            now,
                            signal,
                        )
                    } catch (error) {
                        unreadable++
                        return {
                            name: app.name,
                            status: 'fail',
                            message: describe(error),
                        }
                    }
                    const failing = pending.filter(
                        attempts =>
                            attempts.length >= params.minFailedAttempts &&
                            !attempts.some(
                                attempt =>
                                    attempt.sendAttemptResult === 'SUCCESS',
                            ),
                    ).length
                    if (failing > 0) {
                        undelivered += failing
                        return {
                            name: app.name,
                            status: 'fail',
                            message: `${failing} undelivered after ${params.minFailedAttempts}+ attempts`,
                        }
                    }
                    return pending.length > 0
                        ? {
                              name: app.name,
                              status: 'pass',
                              message: `${pending.length} awaiting Apple's retry`,
                          }
                        : { name: app.name, status: 'pass' }
                }),
            )

            const metrics = { undelivered, unreadable }
            const failing = components.filter(
                component => component.status === 'fail',
            )
            const outcome: CheckOutcome =
                failing.length > 0
                    ? {
                          status: 'fail',
                          message: failing
                              .map(
                                  component =>
                                      `${component.name}: ${component.message}`,
                              )
                              .join('; '),
                          metrics,
                          components,
                      }
                    : {
                          status: 'pass',
                          message: `No undelivered notifications in the last ${params.within}`,
                          metrics,
                          components,
                      }
            return outcome
        },
    }

export function appStoreUndeliveredNotifications(
    id: string,
    options: Pick<UndeliveredNotificationParams, 'notificationUrl'> &
        Partial<UndeliveredNotificationParams> &
        CheckOptions,
) {
    const {
        notificationUrl,
        receiver,
        within = '24h',
        minFailedAttempts = 2,
        ...check
    } = options
    return defineCheck(
        id,
        'appStoreUndeliveredNotifications',
        {
            notificationUrl,
            ...(receiver !== undefined && { receiver }),
            within,
            minFailedAttempts,
        },
        check,
    )
}
