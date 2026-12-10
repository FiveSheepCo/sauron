/**
 * AI spend (OpenRouter) and App Store proceeds, in US dollars, for the spend checks and the
 * dashboard's cost graphs.
 *
 * Proceeds are converted with the latest daily exchange-rate snapshot, and subscriptions are
 * spread evenly over their period (a yearly subscription counts 1/365 of its proceeds per
 * day), so a single annual purchase doesn't look like one very good day.
 */

import { secret } from '../integrations.ts'

const DAY = 86_400_000
const OPENROUTER = 'https://openrouter.ai/api/v1'
/** ExchangeRate-API's open access endpoint: free, no key, updated daily; requires attribution. */
const EXCHANGE_RATES = 'https://open.er-api.com/v6/latest/USD'

/** OpenRouter's key for the whole account in `openrouter_usage`. */
export const ACCOUNT_KEY = '*'

export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10)
export const addDays = (date: string, days: number) =>
    utcDay(Date.parse(date) + days * DAY)

const round = (value: number, digits = 6) =>
    Math.round(value * 10 ** digits) / 10 ** digits

// Exchange rates

/** Stores today's exchange rates once a day. Returns whether a snapshot for today exists. */
export async function importExchangeRates(
    env: Env,
    now: number,
    signal?: AbortSignal,
) {
    const today = utcDay(now)
    const existing = await env.DB.prepare(
        'SELECT 1 AS found FROM fx_rates WHERE date = ? LIMIT 1',
    )
        .bind(today)
        .first<{ found: number }>()
    if (existing) return true

    const res = await fetch(EXCHANGE_RATES, { signal })
    if (!res.ok)
        throw new Error(
            `Fetching exchange rates failed with HTTP ${res.status}`,
        )
    const body = (await res.json()) as {
        result: string
        rates: Record<string, number>
    }
    if (body.result !== 'success') throw new Error('Exchange rates unavailable')

    // The API gives units per US dollar; store dollars per unit.
    await env.DB.batch(
        Object.entries(body.rates)
            .filter(([, perUsd]) => perUsd > 0)
            .map(([currency, perUsd]) =>
                env.DB.prepare(
                    'INSERT OR REPLACE INTO fx_rates (date, currency, usd_per_unit) VALUES (?, ?, ?)',
                ).bind(today, currency, 1 / perUsd),
            ),
    )
    return true
}

/** The latest snapshot's rates: US dollars per unit of each currency. */
export async function latestUsdRates(db: D1Database) {
    const { results } = await db
        .prepare(
            'SELECT currency, usd_per_unit FROM fx_rates WHERE date = (SELECT MAX(date) FROM fx_rates)',
        )
        .all<{ currency: string; usd_per_unit: number }>()
    return new Map(results.map(row => [row.currency, row.usd_per_unit]))
}

// OpenRouter

async function openRouter<T>(
    env: Env,
    path: string,
    signal?: AbortSignal,
): Promise<T> {
    const res = await fetch(`${OPENROUTER}${path}`, {
        headers: {
            Authorization: `Bearer ${secret(env, 'OPENROUTER_MANAGEMENT_KEY')}`,
        },
        signal,
    })
    if (!res.ok)
        throw new Error(
            `OpenRouter ${path.split('?')[0]} failed with HTTP ${res.status}`,
        )
    return (await res.json()) as T
}

type ActivityRow = {
    date: string
    model: string
    usage: number
    requests: number
    prompt_tokens: number
    completion_tokens: number
}

/**
 * Imports OpenRouter's daily activity for the account and for each key, for the last `days`
 * completed UTC days: any day not imported yet, and the last two days again in case they
 * were still being filled in.
 */
export async function importOpenRouterUsage(
    env: Env,
    keyHashes: string[],
    days: number,
    now: number,
    signal?: AbortSignal,
) {
    const today = utcDay(now)
    const dates = Array.from({ length: days }, (_, i) =>
        addDays(today, -(i + 1)),
    )
    let imported = 0

    for (const key of [ACCOUNT_KEY, ...keyHashes]) {
        const { results } = await env.DB.prepare(
            'SELECT date FROM openrouter_usage_days WHERE key_hash = ? AND date >= ?',
        )
            .bind(key, dates.at(-1))
            .all<{ date: string }>()
        const done = new Set(results.map(row => row.date))

        for (const date of dates.filter(
            (date, i) => i < 2 || !done.has(date),
        )) {
            const query = new URLSearchParams({ date })
            if (key !== ACCOUNT_KEY) query.set('api_key_hash', key)
            const { data } = await openRouter<{ data: ActivityRow[] }>(
                env,
                `/activity?${query}`,
                signal,
            )

            // One row per model: the API may split a model across providers and endpoints.
            const byModel = new Map<string, ActivityRow>()
            for (const row of data.filter(row => row.date.startsWith(date))) {
                const total = byModel.get(row.model)
                if (total) {
                    total.usage += row.usage
                    total.requests += row.requests
                    total.prompt_tokens += row.prompt_tokens
                    total.completion_tokens += row.completion_tokens
                } else {
                    byModel.set(row.model, { ...row })
                }
            }

            await env.DB.batch([
                env.DB.prepare(
                    'DELETE FROM openrouter_usage WHERE date = ? AND key_hash = ?',
                ).bind(date, key),
                ...[...byModel.values()].map(row =>
                    env.DB.prepare(
                        `INSERT INTO openrouter_usage (date, key_hash, model, requests, usage_usd, prompt_tokens, completion_tokens)
                         VALUES (?, ?, ?, ?, ?, ?, ?)`,
                    ).bind(
                        date,
                        key,
                        row.model,
                        row.requests,
                        round(row.usage),
                        row.prompt_tokens,
                        row.completion_tokens,
                    ),
                ),
                env.DB.prepare(
                    'INSERT OR REPLACE INTO openrouter_usage_days (date, key_hash, imported_at) VALUES (?, ?, ?)',
                ).bind(date, key, now),
            ])
            imported++
        }
    }
    return imported
}

/** Spend so far today (UTC) on the given keys, from OpenRouter's running per-key totals. */
export async function spendToday(
    env: Env,
    keyHashes: string[],
    signal?: AbortSignal,
) {
    const { data } = await openRouter<{
        data: { hash: string; usage_daily?: number | null }[]
    }>(env, '/keys', signal)
    const wanted = new Set(keyHashes)
    return round(
        data
            .filter(key => wanted.has(key.hash))
            .reduce((sum, key) => sum + (key.usage_daily ?? 0), 0),
    )
}

export async function openRouterCredits(env: Env, signal?: AbortSignal) {
    const { data } = await openRouter<{
        data: { total_credits: number; total_usage: number }
    }>(env, '/credits', signal)
    return {
        remaining: round(data.total_credits - data.total_usage),
        purchased: data.total_credits,
    }
}

// Proceeds and spend series

/** Days a subscription period covers, from the sales report's "Period" ("1 Month", "1 Year"). */
export function periodDays(period: string) {
    const match = /^(\d+)\s+(day|week|month|year)s?$/i.exec(period.trim())
    if (!match) return 1
    const unit = { day: 1, week: 7, month: 30.4375, year: 365.25 }[
        match[2]?.toLowerCase() as 'day'
    ]
    return Number(match[1]) * unit
}

export type CostPoint = { date: string; spendUsd: number; proceedsUsd: number }

export type CostSeries = {
    days: CostPoint[]
    /** Bundle IDs that aren't in `app_store_apps` (yet). */
    missingApps: string[]
    /** Currencies without an exchange rate; their proceeds are left out. */
    unconvertedCurrencies: string[]
}

/**
 * Spend and proceeds per day from `from` to `to` (inclusive) for some OpenRouter keys and
 * App Store apps.
 */
export async function costSeries(
    db: D1Database,
    {
        keyHashes,
        appBundleIds,
        from,
        to,
    }: {
        keyHashes: string[]
        appBundleIds: string[]
        from: string
        to: string
    },
): Promise<CostSeries> {
    const days = new Map<string, CostPoint>()
    for (let date = from; date <= to; date = addDays(date, 1)) {
        days.set(date, { date, spendUsd: 0, proceedsUsd: 0 })
    }

    const [apps, spend, rates] = await Promise.all([
        db
            .prepare(
                'SELECT bundle_id, sku FROM app_store_apps WHERE bundle_id IN (SELECT value FROM json_each(?))',
            )
            .bind(JSON.stringify(appBundleIds))
            .all<{ bundle_id: string; sku: string }>(),
        db
            .prepare(
                `SELECT date, SUM(usage_usd) AS usd FROM openrouter_usage
                 WHERE key_hash IN (SELECT value FROM json_each(?)) AND date BETWEEN ? AND ? GROUP BY date`,
            )
            .bind(JSON.stringify(keyHashes), from, to)
            .all<{ date: string; usd: number }>(),
        latestUsdRates(db),
    ])
    for (const row of spend.results) {
        const point = days.get(row.date)
        if (point) point.spendUsd = round(row.usd)
    }

    const skus = apps.results.map(app => app.sku)
    const found = new Set(apps.results.map(app => app.bundle_id))
    const missingApps = appBundleIds.filter(bundleId => !found.has(bundleId))

    // Look back a year and a bit so yearly subscriptions bought earlier still count for these days.
    const { results: sales } = await db
        .prepare(
            `SELECT date, period, currency, SUM(proceeds) AS proceeds FROM app_store_sales
             WHERE parent_sku IN (SELECT value FROM json_each(?)) AND date BETWEEN ? AND ?
             GROUP BY date, period, currency`,
        )
        .bind(JSON.stringify(skus), addDays(from, -370), to)
        .all<{
            date: string
            period: string
            currency: string
            proceeds: number
        }>()

    const unconverted = new Set<string>()
    for (const sale of sales) {
        const rate = rates.get(sale.currency)
        if (rate === undefined) {
            if (sale.proceeds !== 0) unconverted.add(sale.currency)
            continue
        }
        const usd = sale.proceeds * rate
        const span = periodDays(sale.period)
        const perDay = usd / span
        const start = Date.parse(sale.date)
        const end = start + Math.ceil(span) * DAY
        for (
            let day = Math.max(start, Date.parse(from));
            day < end && day <= Date.parse(to);
            day += DAY
        ) {
            const point = days.get(utcDay(day))
            // The last partial day of a period gets only its share.
            if (point)
                point.proceedsUsd +=
                    perDay * Math.min(1, (start + span * DAY - day) / DAY)
        }
    }
    for (const point of days.values())
        point.proceedsUsd = round(point.proceedsUsd, 4)

    return {
        days: [...days.values()],
        missingApps,
        unconvertedCurrencies: [...unconverted],
    }
}

/** Newest App Store report day that has been imported. */
export async function latestSalesDay(db: D1Database) {
    const row = await db
        .prepare('SELECT MAX(date) AS date FROM app_store_sales_days')
        .first<{ date: string | null }>()
    return row?.date ?? null
}
