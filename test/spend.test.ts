import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    aiSpendKind,
    creditsKind,
} from '../src/worker/monitoring/checks/spend.ts'
import {
    addDays,
    costSeries,
    importExchangeRates,
    importOpenRouterUsage,
    periodDays,
} from '../src/worker/monitoring/spend.ts'
import { createTestD1, type TestD1 } from './helpers/d1.ts'

const NOW = Date.UTC(2026, 10, 11, 12, 0)
const KEY = 'key-chat'

afterEach(() => {
    vi.unstubAllGlobals()
})

function stubFetch(handler: (url: URL) => unknown) {
    const urls: URL[] = []
    vi.stubGlobal('fetch', (input: string | URL) => {
        const url = new URL(input)
        urls.push(url)
        const body = handler(url)
        return Promise.resolve(
            body === undefined
                ? new Response('not found', { status: 404 })
                : new Response(JSON.stringify(body), {
                      headers: { 'Content-Type': 'application/json' },
                  }),
        )
    })
    return urls
}

/** A chat app with proceeds in EUR and USD, and exchange rates for both. */
function seed(db: TestD1) {
    db.query(
        "INSERT INTO app_store_apps VALUES ('com.example.Chat', '2', 'CH', 'Chat', 'payment-backend', 1, 0, 0)",
    )
    db.query(
        "INSERT INTO fx_rates VALUES ('2026-11-11', 'EUR', 1.1), ('2026-11-11', 'USD', 1)",
    )
}

function sale(
    db: TestD1,
    date: string,
    period: string,
    currency: string,
    proceeds: number,
) {
    db.query(
        'INSERT INTO app_store_sales VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)',
        date,
        'CH',
        `CH.${period || 'iap'}.${date}`,
        period ? 'IAY' : 'IA1',
        period ? 'New' : '',
        period,
        currency,
        proceeds,
    )
}

describe('subscription periods', () => {
    it('turns report periods into days', () => {
        expect(periodDays('1 Week')).toBe(7)
        expect(periodDays('1 Month')).toBe(30.4375)
        expect(periodDays('6 Months')).toBe(182.625)
        expect(periodDays('1 Year')).toBe(365.25)
        expect(periodDays('')).toBe(1)
    })
})

describe('cost series', () => {
    it('spreads subscriptions over their period and converts currencies', async () => {
        const db = createTestD1()
        seed(db)
        // A yearly subscription bought 100 days earlier: 1 EUR (1.10 USD) a day.
        sale(db, '2026-08-01', '1 Year', 'EUR', 365.25)
        // A one-time purchase counts on its day only.
        sale(db, '2026-11-05', '', 'USD', 4)
        db.query(
            "INSERT INTO openrouter_usage VALUES ('2026-11-05', ?, 'gpt', 3, 0.5, 0, 0), ('2026-11-05', 'other-key', 'gpt', 1, 9, 0, 0)",
            KEY,
        )

        const series = await costSeries(db, {
            keyHashes: [KEY],
            appBundleIds: ['com.example.Chat'],
            from: '2026-11-04',
            to: '2026-11-06',
        })
        expect(series.missingApps).toEqual([])
        expect(series.days).toEqual([
            { date: '2026-11-04', spendUsd: 0, proceedsUsd: 1.1 },
            { date: '2026-11-05', spendUsd: 0.5, proceedsUsd: 5.1 },
            { date: '2026-11-06', spendUsd: 0, proceedsUsd: 1.1 },
        ])
    })

    it('reports apps and currencies it cannot account for', async () => {
        const db = createTestD1()
        seed(db)
        sale(db, '2026-11-05', '', 'JPY', 500)
        const series = await costSeries(db, {
            keyHashes: [KEY],
            appBundleIds: ['com.example.Chat', 'com.example.Unknown'],
            from: '2026-11-05',
            to: '2026-11-05',
        })
        expect(series.missingApps).toEqual(['com.example.Unknown'])
        expect(series.unconvertedCurrencies).toEqual(['JPY'])
    })
})

describe('AI spend vs proceeds', () => {
    const params = {
        keyHashes: [KEY],
        appBundleIds: ['com.example.Chat'],
        windowDays: 10,
    }
    const context = (db: TestD1) => ({
        env: { DB: db, OPENROUTER_MANAGEMENT_KEY: 'k' } as unknown as Env,
        signal: new AbortController().signal,
        now: NOW,
    })

    function prepare(spendPerDay: number, proceedsPerDay: number) {
        const db = createTestD1()
        seed(db)
        for (let i = 0; i < 365; i++) {
            db.query(
                'INSERT INTO app_store_sales_days VALUES (?, 0, 1)',
                addDays('2026-11-09', -i),
            )
        }
        for (let i = 0; i < 10; i++) {
            const date = addDays('2026-11-09', -i)
            sale(db, date, '', 'USD', proceedsPerDay)
            db.query(
                "INSERT INTO openrouter_usage VALUES (?, ?, 'gpt', 1, ?, 0, 0)",
                date,
                KEY,
                spendPerDay,
            )
            db.query(
                'INSERT INTO openrouter_usage_days VALUES (?, ?, 0)',
                date,
                KEY,
            )
        }
        return db
    }

    it('compares spend with proceeds over the same days, and today with an average day', async () => {
        const db = prepare(1, 10)
        stubFetch(url =>
            url.pathname.endsWith('/keys')
                ? {
                      data: [
                          { hash: KEY, usage_daily: 6 },
                          { hash: 'other', usage_daily: 50 },
                      ],
                  }
                : undefined,
        )
        const outcome = await aiSpendKind.run(params, context(db))
        expect(outcome).toMatchObject({
            status: 'pass',
            message:
                '10% of proceeds over 10 days ($10.00 of $100.00), $6.00 today',
            metrics: {
                spendToProceeds: 0.1,
                todayToDailyProceeds: 0.6,
                spendTodayUsd: 6,
            },
        })
    })

    it('leaves out days before ignoreBefore, comparing over the shorter window', async () => {
        const db = prepare(1, 10)
        // A spike before the cutoff doesn't count.
        db.query(
            "UPDATE openrouter_usage SET usage_usd = 500 WHERE date = '2026-11-01'",
        )
        stubFetch(() => ({ data: [{ hash: KEY, usage_daily: 0 }] }))
        const outcome = await aiSpendKind.run(
            { ...params, ignoreBefore: '2026-11-05' },
            context(db),
        )
        expect(outcome).toMatchObject({
            status: 'pass',
            message:
                '10% of proceeds over 5 days since 2026-11-05 ($5.00 of $50.00), $0.00 today',
            metrics: { spendToProceeds: 0.1, averageDailyProceedsUsd: 10 },
        })
    })

    it('treats spend without any proceeds as far over the limit', async () => {
        const db = prepare(1, 0)
        stubFetch(() => ({ data: [{ hash: KEY, usage_daily: 0 }] }))
        const outcome = await aiSpendKind.run(params, context(db))
        expect(outcome.metrics?.spendToProceeds).toBe(999)
    })

    it('fails when its data is missing', async () => {
        const db = createTestD1()
        seed(db)
        stubFetch(() => ({ data: [] }))
        expect(await aiSpendKind.run(params, context(db))).toEqual({
            status: 'fail',
            message: 'No App Store sales imported yet',
        })
        db.query("INSERT INTO app_store_sales_days VALUES ('2026-11-09', 0, 1)")
        expect(await aiSpendKind.run(params, context(db))).toEqual({
            status: 'fail',
            message: 'OpenRouter usage not imported yet',
        })
    })

    it('fails while the sales backfill is incomplete, since older yearly subscriptions are missing', async () => {
        const db = prepare(1, 10)
        db.query("DELETE FROM app_store_sales_days WHERE date < '2026-07-15'")
        stubFetch(() => ({ data: [] }))
        expect(await aiSpendKind.run(params, context(db))).toEqual({
            status: 'fail',
            message: 'App Store sales backfill incomplete (118 of 365 days)',
        })
    })
})

describe('credits', () => {
    it('estimates how long the remaining credit lasts', async () => {
        const db = createTestD1()
        for (let i = 1; i <= 14; i++) {
            const date = addDays('2026-11-11', -i)
            db.query(
                "INSERT INTO openrouter_usage VALUES (?, '*', 'gpt', 1, 2, 0, 0)",
                date,
            )
            db.query(
                "INSERT INTO openrouter_usage_days VALUES (?, '*', 0)",
                date,
            )
        }
        stubFetch(() => ({ data: { total_credits: 100, total_usage: 70 } }))
        const outcome = await creditsKind.run(
            { averageDays: 14 },
            {
                env: {
                    DB: db,
                    OPENROUTER_MANAGEMENT_KEY: 'k',
                } as unknown as Env,
                signal: new AbortController().signal,
                now: NOW,
            },
        )
        expect(outcome).toMatchObject({
            status: 'pass',
            message: '$30.00 left, about 15 days at the recent average',
            metrics: { remainingUsd: 30, runwayDays: 15 },
        })
    })
})

describe('imports', () => {
    it('stores daily OpenRouter usage per key and for the account, one row per model', async () => {
        const db = createTestD1()
        const env = { DB: db, OPENROUTER_MANAGEMENT_KEY: 'k' } as unknown as Env
        const urls = stubFetch(url => ({
            data:
                url.searchParams.get('date') === '2026-11-10'
                    ? [
                          {
                              date: '2026-11-10',
                              model: 'gpt',
                              usage: 1.25,
                              requests: 2,
                              prompt_tokens: 10,
                              completion_tokens: 5,
                          },
                          {
                              date: '2026-11-10',
                              model: 'gpt',
                              usage: 0.75,
                              requests: 1,
                              prompt_tokens: 4,
                              completion_tokens: 2,
                          },
                      ]
                    : [],
        }))
        await importOpenRouterUsage(env, [KEY], 3, NOW)
        expect(
            db.query(
                "SELECT key_hash, model, requests, usage_usd FROM openrouter_usage WHERE date = '2026-11-10' ORDER BY key_hash",
            ),
        ).toEqual([
            { key_hash: '*', model: 'gpt', requests: 3, usage_usd: 2 },
            { key_hash: KEY, model: 'gpt', requests: 3, usage_usd: 2 },
        ])
        expect(
            db.query('SELECT COUNT(*) AS days FROM openrouter_usage_days'),
        ).toEqual([{ days: 6 }])
        // Per-key requests filter by key; account requests don't.
        expect(
            urls.filter(url => url.searchParams.get('api_key_hash') === KEY),
        ).toHaveLength(3)

        // A later run refreshes the last two days and skips older days it already has.
        urls.length = 0
        await importOpenRouterUsage(env, [KEY], 3, NOW)
        expect(urls.map(url => url.searchParams.get('date')).sort()).toEqual([
            '2026-11-09',
            '2026-11-09',
            '2026-11-10',
            '2026-11-10',
        ])
    })

    it('stores a daily exchange-rate snapshot as dollars per unit, once a day', async () => {
        const db = createTestD1()
        const env = { DB: db } as unknown as Env
        const urls = stubFetch(() => ({
            result: 'success',
            rates: { USD: 1, EUR: 0.8, JPY: 160 },
        }))
        await importExchangeRates(env, NOW)
        await importExchangeRates(env, NOW)
        expect(urls).toHaveLength(1)
        expect(
            db.query(
                'SELECT currency, usd_per_unit FROM fx_rates ORDER BY currency',
            ),
        ).toEqual([
            { currency: 'EUR', usd_per_unit: 1.25 },
            { currency: 'JPY', usd_per_unit: 0.00625 },
            { currency: 'USD', usd_per_unit: 1 },
        ])
    })
})
