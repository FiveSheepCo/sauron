import { type CheckOptions, defineCheck } from '../definitions.ts'
import {
    ACCOUNT_KEY,
    addDays,
    costSeries,
    importOpenRouterUsage,
    latestSalesDay,
    openRouterCredits,
    spendToday,
    utcDay,
} from '../spend.ts'
import type { CheckKind } from './types.ts'

const usd = (value: number) => `$${value.toFixed(2)}`
const percent = (ratio: number) => `${Math.round(ratio * 100)}%`
/** Ratios are capped so "spend with no proceeds at all" stays a finite, comparable number. */
const ratio = (part: number, whole: number) =>
    whole > 0 ? Math.min(part / whole, 999) : part > 0 ? 999 : 0

// OpenRouter usage import

export type OpenRouterUsageParams = {
    /** Keys to import per key; the whole account is always imported too. */
    keyHashes: string[]
    /** How many completed days to keep filled in (OpenRouter keeps 30). */
    days: number
}

/** Imports OpenRouter's daily activity per key and for the whole account into D1. */
export const openRouterUsageKind: CheckKind<OpenRouterUsageParams> = {
    integrations: ['openRouter'],
    async run(params, { env, signal, now }) {
        const imported = await importOpenRouterUsage(
            env,
            params.keyHashes,
            params.days,
            now,
            signal,
        )
        return {
            status: 'pass',
            message: `Usage imported through ${addDays(utcDay(now), -1)}`,
            metrics: { importedDays: imported },
        }
    },
}

export function openRouterUsage(
    id: string,
    options: Pick<OpenRouterUsageParams, 'keyHashes'> &
        Partial<OpenRouterUsageParams> &
        CheckOptions,
) {
    const { keyHashes, days = 30, ...check } = options
    return defineCheck(id, 'openRouterUsage', { keyHashes, days }, check)
}

// Credits

export type CreditsParams = {
    /** Days of account-wide spend to average for the runway. */
    averageDays: number
}

/**
 * OpenRouter's remaining credit and how long it lasts at the recent average spend. Running
 * out would stop every AI service at once.
 */
export const creditsKind: CheckKind<CreditsParams> = {
    integrations: ['openRouter'],
    async run(params, { env, signal, now }) {
        const credits = await openRouterCredits(env, signal)
        const since = addDays(utcDay(now), -params.averageDays)
        const usage = await env.DB.prepare(
            `SELECT COUNT(DISTINCT date) AS days, COALESCE(SUM(usage_usd), 0) AS usd FROM openrouter_usage_days d
             LEFT JOIN openrouter_usage u USING (date, key_hash) WHERE d.key_hash = ? AND d.date >= ?`,
        )
            .bind(ACCOUNT_KEY, since)
            .first<{ days: number; usd: number }>()
        const averageDaily =
            usage && usage.days > 0 ? usage.usd / usage.days : 0
        const runwayDays =
            averageDaily > 0
                ? Math.min(credits.remaining / averageDaily, 9999)
                : 9999
        return {
            status: 'pass',
            message:
                averageDaily > 0
                    ? `${usd(credits.remaining)} left, about ${Math.round(runwayDays)} days at the recent average`
                    : `${usd(credits.remaining)} left`,
            metrics: {
                remainingUsd: credits.remaining,
                averageDailySpendUsd: Math.round(averageDaily * 1e4) / 1e4,
                runwayDays: Math.round(runwayDays),
            },
        }
    },
}

export function openRouterCreditsCheck(
    id: string,
    options: Partial<CreditsParams> & CheckOptions,
) {
    const { averageDays = 14, ...check } = options
    return defineCheck(id, 'openRouterCredits', { averageDays }, check)
}

// AI spend vs proceeds

export type AiSpendParams = {
    /** OpenRouter keys the service uses. */
    keyHashes: string[]
    /** Bundle IDs of the apps whose proceeds pay for that spend. */
    appBundleIds: string[]
    /** Window, in days, that spend and proceeds are compared over. */
    windowDays: number
    /**
     * First day (`YYYY-MM-DD`, UTC) the comparison may include. Leaves out a known, fixed
     * problem (such as an abuse spike) without waiting for it to leave the window; until then
     * the window is shorter. Has no effect, and can be removed, once the window starts later.
     */
    ignoreBefore?: string
}

/**
 * Compares a service's AI spend with the App Store proceeds of the apps it serves, over a
 * window ending on the newest imported sales report (so both sides cover the same days), and
 * today's spend with an average day of proceeds. The check itself only fails when data is
 * missing; rules on its metrics raise the spend alerts:
 * - `spendToProceeds`: spend ÷ proceeds over the window
 * - `todayToDailyProceeds`: today's spend so far ÷ average daily proceeds
 */
/** Days of sales history needed before proceeds are complete (the longest subscription period). */
const SALES_HISTORY_DAYS = 365

export const aiSpendKind: CheckKind<AiSpendParams> = {
    integrations: ['openRouter'],
    async run(params, { env, signal }) {
        const latest = await latestSalesDay(env.DB)
        if (!latest)
            return {
                status: 'fail',
                message: 'No App Store sales imported yet',
            }
        const windowStart = addDays(latest, -(params.windowDays - 1))
        const from =
            params.ignoreBefore && params.ignoreBefore > windowStart
                ? params.ignoreBefore
                : windowStart
        if (from > latest)
            return {
                status: 'fail',
                message: `No App Store sales imported since ${from} yet`,
            }
        const windowDays =
            Math.round((Date.parse(latest) - Date.parse(from)) / 86_400_000) + 1

        const [series, today, imported, salesDays] = await Promise.all([
            costSeries(env.DB, {
                keyHashes: params.keyHashes,
                appBundleIds: params.appBundleIds,
                from,
                to: latest,
            }),
            spendToday(env, params.keyHashes, signal),
            env.DB.prepare(
                `SELECT COUNT(DISTINCT date) AS days FROM openrouter_usage_days
                 WHERE key_hash IN (SELECT value FROM json_each(?)) AND date BETWEEN ? AND ?`,
            )
                .bind(JSON.stringify(params.keyHashes), from, latest)
                .first<{ days: number }>(),
            env.DB.prepare(
                'SELECT COUNT(*) AS days FROM app_store_sales_days WHERE date BETWEEN ? AND ?',
            )
                .bind(addDays(latest, -(SALES_HISTORY_DAYS - 1)), latest)
                .first<{ days: number }>(),
        ])

        if (series.missingApps.length > 0) {
            return {
                status: 'fail',
                message: `Unknown app: ${series.missingApps.join(', ')}`,
            }
        }
        // OpenRouter keeps 30 days of activity, so a window can't be filled beyond that.
        if ((imported?.days ?? 0) < Math.min(windowDays, 28) - 2) {
            return {
                status: 'fail',
                message: 'OpenRouter usage not imported yet',
            }
        }

        // Yearly subscriptions bought up to a year ago still count towards the window's proceeds,
        // so a partial sales backfill would understate them and raise false spend alerts.
        const salesHistory = salesDays?.days ?? 0
        if (salesHistory < SALES_HISTORY_DAYS - 5) {
            return {
                status: 'fail',
                message: `App Store sales backfill incomplete (${salesHistory} of ${SALES_HISTORY_DAYS} days)`,
            }
        }

        const spend = series.days.reduce((sum, day) => sum + day.spendUsd, 0)
        const proceeds = series.days.reduce(
            (sum, day) => sum + day.proceedsUsd,
            0,
        )
        const averageDailyProceeds = proceeds / windowDays
        const spendToProceeds = ratio(spend, proceeds)
        const todayToDailyProceeds = ratio(today, averageDailyProceeds)

        return {
            status: 'pass',
            message: `${percent(spendToProceeds)} of proceeds over ${windowDays} days${from === windowStart ? '' : ` since ${from}`} (${usd(spend)} of ${usd(proceeds)}), ${usd(today)} today`,
            metrics: {
                spendUsd: Math.round(spend * 100) / 100,
                proceedsUsd: Math.round(proceeds * 100) / 100,
                spendTodayUsd: Math.round(today * 100) / 100,
                averageDailyProceedsUsd:
                    Math.round(averageDailyProceeds * 100) / 100,
                spendToProceeds: Math.round(spendToProceeds * 1000) / 1000,
                todayToDailyProceeds:
                    Math.round(todayToDailyProceeds * 1000) / 1000,
            },
            ...(series.unconvertedCurrencies.length > 0 && {
                components: series.unconvertedCurrencies.map(currency => ({
                    name: currency,
                    status: 'fail' as const,
                    message: 'No exchange rate; proceeds left out',
                })),
            }),
        }
    },
}

export function aiSpend(
    id: string,
    options: Pick<AiSpendParams, 'keyHashes' | 'appBundleIds'> &
        Partial<AiSpendParams> &
        CheckOptions,
) {
    const {
        keyHashes,
        appBundleIds,
        windowDays = 30,
        ignoreBefore,
        ...check
    } = options
    if (
        ignoreBefore !== undefined &&
        !(
            /^\d{4}-\d{2}-\d{2}$/.test(ignoreBefore) &&
            !Number.isNaN(Date.parse(ignoreBefore))
        )
    ) {
        throw new Error(
            `${id}: ignoreBefore must be a date like 2026-11-01, got "${ignoreBefore}"`,
        )
    }
    return defineCheck(
        id,
        'aiSpend',
        {
            keyHashes,
            appBundleIds,
            windowDays,
            ...(ignoreBefore !== undefined && { ignoreBefore }),
        },
        check,
    )
}
