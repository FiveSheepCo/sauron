import { importPKCS8, SignJWT } from 'jose'
import { type Secrets, secret } from '../integrations.ts'

/**
 * Minimal clients for the two Apple APIs Sauron reads:
 * - App Store Connect API (team key with the Sales role): app metadata and sales reports.
 * - App Store Server API (In-App Purchase key, per app): test notifications and notification history.
 *
 * Only read calls, plus requesting test notifications, which Apple delivers to the app's own
 * notification URL. Never logs keys, tokens, or response bodies.
 */

/** The `appStore` integration's secrets (any `Env`; missing ones fail the check). */
export type AppleEnv =
    | Secrets<
          | 'APPLE_ISSUER_ID'
          | 'APPLE_IAP_KEY_ID'
          | 'APPLE_IAP_PRIVATE_KEY'
          | 'APPLE_SALES_KEY_ID'
          | 'APPLE_SALES_PRIVATE_KEY'
          | 'APPLE_VENDOR_NUMBER'
      >
    | Env

const CONNECT_API = 'https://api.appstoreconnect.apple.com'
const SERVER_API = 'https://api.storekit.itunes.apple.com'

export class AppleApiError extends Error {
    constructor(
        readonly status: number,
        what: string,
    ) {
        super(`${what} failed with HTTP ${status}`)
    }
}

/**
 * Limits for read requests. Apple sometimes takes over a minute to answer; one slow request
 * shouldn't use up a check's whole time, so each attempt has its own deadline and a slow or
 * failing one is tried once more.
 */
export const READ_REQUESTS = {
    timeoutMs: 15_000,
    attempts: 2,
    retryDelayMs: 500,
}

const delay = (ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
        signal?.throwIfAborted()
        const timer = setTimeout(resolve, ms)
        signal?.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(signal.reason)
        })
    })

/**
 * Fetches for a read call. A timed-out attempt, a network error, a 429, or a 5xx is retried;
 * the last attempt's response is returned whatever its status, for the caller to judge.
 * Only for requests that are safe to repeat.
 */
async function fetchRead(
    what: string,
    url: string | URL,
    init: RequestInit,
    signal?: AbortSignal,
): Promise<Response> {
    for (let attempt = 1; ; attempt++) {
        const last = attempt >= READ_REQUESTS.attempts
        const deadline = AbortSignal.timeout(READ_REQUESTS.timeoutMs)
        try {
            const res = await fetch(url, {
                ...init,
                signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
            })
            if (last || !(res.status === 429 || res.status >= 500)) return res
            await res.body?.cancel()
        } catch (error) {
            if (signal?.aborted) throw error
            if (last) {
                throw deadline.aborted ? new Error(`${what} timed out`) : error
            }
        }
        await delay(READ_REQUESTS.retryDelayMs, signal)
    }
}

/** Secrets may store the PEM with literal "\n" sequences instead of line breaks. */
function normalizePem(pem: string) {
    return pem.replaceAll('\\n', '\n').trim()
}

async function signToken(
    env: AppleEnv,
    keyId: string,
    privateKey: string,
    claims: Record<string, unknown>,
) {
    return new SignJWT(claims)
        .setProtectedHeader({ alg: 'ES256', kid: keyId, typ: 'JWT' })
        .setIssuer(secret(env, 'APPLE_ISSUER_ID'))
        .setAudience('appstoreconnect-v1')
        .setIssuedAt()
        .setExpirationTime('10m')
        .sign(await importPKCS8(normalizePem(privateKey), 'ES256'))
}

const connectToken = (env: AppleEnv) =>
    signToken(
        env,
        secret(env, 'APPLE_SALES_KEY_ID'),
        secret(env, 'APPLE_SALES_PRIVATE_KEY'),
        {},
    )

const serverToken = (env: AppleEnv, bundleId: string) =>
    signToken(
        env,
        secret(env, 'APPLE_IAP_KEY_ID'),
        secret(env, 'APPLE_IAP_PRIVATE_KEY'),
        {
            bid: bundleId,
        },
    )

// App Store Connect: apps

export type AppStoreApp = {
    appleId: string
    bundleId: string
    sku: string
    name: string
    /** Production App Store Server Notifications URL, if any. */
    notificationUrl: string | null
}

export async function listApps(
    env: AppleEnv,
    signal?: AbortSignal,
): Promise<AppStoreApp[]> {
    const apps: AppStoreApp[] = []
    let url: string | null =
        `${CONNECT_API}/v1/apps?limit=200&fields[apps]=bundleId,name,sku,subscriptionStatusUrl`
    const token = await connectToken(env)
    while (url) {
        const res = await fetchRead(
            'Listing App Store apps',
            url,
            { headers: { Authorization: `Bearer ${token}` } },
            signal,
        )
        if (!res.ok)
            throw new AppleApiError(res.status, 'Listing App Store apps')
        const body = (await res.json()) as {
            data: {
                id: string
                attributes: {
                    bundleId: string
                    name: string
                    sku: string
                    subscriptionStatusUrl?: string | null
                }
            }[]
            links?: { next?: string }
        }
        for (const app of body.data) {
            apps.push({
                appleId: app.id,
                bundleId: app.attributes.bundleId,
                sku: app.attributes.sku,
                name: app.attributes.name,
                notificationUrl: app.attributes.subscriptionStatusUrl || null,
            })
        }
        url = body.links?.next ?? null
    }
    return apps
}

// App Store Connect: sales reports

export type SalesRow = {
    /** SKU of the app the sale belongs to (the product's own SKU for app purchases). */
    parentSku: string
    productSku: string
    productType: string
    /** "New", "Renewal", or "" for anything that isn't a subscription. */
    subscription: string
    /** Subscription period such as "1 Month", or "". */
    period: string
    currency: string
    units: number
    /** Total developer proceeds for these units, in `currency`. */
    proceeds: number
}

/**
 * Downloads the daily summary sales report for a day (YYYY-MM-DD, Apple's report day).
 * Returns `null` when Apple has no report for that day: either it isn't published yet, or
 * there were no sales.
 */
export async function downloadDailySales(
    env: AppleEnv,
    date: string,
    signal?: AbortSignal,
): Promise<SalesRow[] | null> {
    const query = new URLSearchParams({
        'filter[frequency]': 'DAILY',
        'filter[reportType]': 'SALES',
        'filter[reportSubType]': 'SUMMARY',
        'filter[vendorNumber]': secret(env, 'APPLE_VENDOR_NUMBER'),
        'filter[reportDate]': date,
        'filter[version]': '1_1',
    })
    const res = await fetch(`${CONNECT_API}/v1/salesReports?${query}`, {
        headers: {
            Authorization: `Bearer ${await connectToken(env)}`,
            Accept: 'application/a-gzip',
        },
        signal,
    })
    if (res.status === 404) {
        await res.body?.cancel()
        return null
    }
    if (!res.ok || !res.body)
        throw new AppleApiError(
            res.status,
            `Downloading the sales report for ${date}`,
        )
    const text = await new Response(
        res.body.pipeThrough(new DecompressionStream('gzip')),
    ).text()
    return parseSalesReport(text)
}

export function parseSalesReport(tsv: string): SalesRow[] {
    const [header, ...lines] = tsv.trim().split('\n')
    if (!header) return []
    const columns = header.split('\t').map(column => column.trim())
    const index = (name: string) => {
        const i = columns.indexOf(name)
        if (i === -1) throw new Error(`Sales report has no "${name}" column`)
        return i
    }
    const at = {
        sku: index('SKU'),
        parent: index('Parent Identifier'),
        type: index('Product Type Identifier'),
        subscription: index('Subscription'),
        period: index('Period'),
        currency: index('Currency of Proceeds'),
        units: index('Units'),
        proceeds: index('Developer Proceeds'),
    }
    return lines
        .filter(line => line.trim() !== '')
        .map(line => {
            const cells = line.split('\t').map(cell => cell.trim())
            const units = Number(cells[at.units] ?? 0)
            const perUnit = Number(cells[at.proceeds] ?? 0)
            const sku = cells[at.sku] ?? ''
            return {
                parentSku: cells[at.parent] || sku,
                productSku: sku,
                productType: cells[at.type] ?? '',
                subscription: cells[at.subscription] ?? '',
                period: cells[at.period] ?? '',
                currency: cells[at.currency] ?? '',
                units,
                // "Developer Proceeds" is per unit; units are negative for refunds.
                proceeds: Math.round(units * perUnit * 1e6) / 1e6,
            }
        })
}

// App Store Server API: notifications

export type SendAttempt = { attemptDate: number; sendAttemptResult: string }

export async function requestTestNotification(
    env: AppleEnv,
    bundleId: string,
    signal?: AbortSignal,
): Promise<string> {
    // Not retried: each request makes Apple send another notification. It gets the same
    // deadline as a read, so a hanging Apple doesn't use up the check's whole time.
    const deadline = AbortSignal.timeout(READ_REQUESTS.timeoutMs)
    let res: Response
    try {
        res = await fetch(`${SERVER_API}/inApps/v1/notifications/test`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${await serverToken(env, bundleId)}`,
            },
            signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        })
    } catch (error) {
        if (deadline.aborted && !signal?.aborted)
            throw new Error('Requesting a test notification timed out')
        throw error
    }
    if (!res.ok)
        throw new AppleApiError(res.status, 'Requesting a test notification')
    const body = (await res.json()) as { testNotificationToken: string }
    return body.testNotificationToken
}

/** Delivery attempts of a test notification so far; empty until Apple's first attempt. */
export async function getTestNotificationAttempts(
    env: AppleEnv,
    bundleId: string,
    testNotificationToken: string,
    signal?: AbortSignal,
): Promise<SendAttempt[]> {
    const res = await fetchRead(
        'Checking the test notification',
        `${SERVER_API}/inApps/v1/notifications/test/${encodeURIComponent(testNotificationToken)}`,
        {
            headers: {
                Authorization: `Bearer ${await serverToken(env, bundleId)}`,
            },
        },
        signal,
    )
    // Apple answers 404 until it has made the first attempt.
    if (res.status === 404) {
        await res.body?.cancel()
        return []
    }
    if (!res.ok)
        throw new AppleApiError(res.status, 'Checking the test notification')
    const body = (await res.json()) as { sendAttempts?: SendAttempt[] }
    return body.sendAttempts ?? []
}

/** Notifications in a time range that haven't reached the server yet, with their attempts. */
export async function undeliveredNotifications(
    env: AppleEnv,
    bundleId: string,
    since: number,
    until: number,
    signal?: AbortSignal,
): Promise<SendAttempt[][]> {
    const results: SendAttempt[][] = []
    let paginationToken: string | undefined
    const token = await serverToken(env, bundleId)
    do {
        const url = new URL(`${SERVER_API}/inApps/v1/notifications/history`)
        if (paginationToken)
            url.searchParams.set('paginationToken', paginationToken)
        // A POST, but it only reads, so it's safe to retry.
        const res = await fetchRead(
            'Reading the notification history',
            url,
            {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    startDate: since,
                    endDate: until,
                    onlyFailures: true,
                }),
            },
            signal,
        )
        if (!res.ok)
            throw new AppleApiError(
                res.status,
                'Reading the notification history',
            )
        const body = (await res.json()) as {
            notificationHistory?: { sendAttempts?: SendAttempt[] }[]
            hasMore?: boolean
            paginationToken?: string
        }
        for (const notification of body.notificationHistory ?? []) {
            results.push(notification.sendAttempts ?? [])
        }
        paginationToken = body.hasMore ? body.paginationToken : undefined
    } while (paginationToken)
    return results
}
