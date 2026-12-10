import { gzipSync } from 'node:zlib'
import { exportPKCS8, generateKeyPair } from 'jose'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
    parseSalesReport,
    READ_REQUESTS,
} from '../src/worker/monitoring/apple.ts'
import {
    notificationSetupKind,
    receiverName,
    salesReportsKind,
    testNotificationsKind,
    undeliveredNotificationsKind,
} from '../src/worker/monitoring/checks/appStore.ts'
import { createTestD1, type TestD1 } from './helpers/d1.ts'

const NOW = Date.UTC(2026, 10, 11, 0, 15)
const BILLING = 'https://billing.example.com/notification'

let privateKey: string
beforeAll(async () => {
    const { privateKey: key } = await generateKeyPair('ES256', {
        extractable: true,
    })
    privateKey = await exportPKCS8(key)
})

function env(db: TestD1) {
    return {
        DB: db,
        APPLE_ISSUER_ID: 'issuer',
        APPLE_IAP_KEY_ID: 'IAPKEY',
        APPLE_IAP_PRIVATE_KEY: privateKey,
        APPLE_SALES_KEY_ID: 'SALESKEY',
        APPLE_SALES_PRIVATE_KEY: privateKey,
        APPLE_VENDOR_NUMBER: '12345678',
    } as unknown as Env
}

const context = (db: TestD1) => ({
    env: env(db),
    signal: new AbortController().signal,
    now: NOW,
})

type App = {
    id: string
    bundleId: string
    sku: string
    name: string
    url?: string
}

const KEYBOARD: App = {
    id: '1',
    bundleId: 'com.example.Keyboard',
    sku: 'MK',
    name: 'Keyboard',
    url: BILLING,
}
const CHAT: App = {
    id: '2',
    bundleId: 'com.example.Chat',
    sku: 'CH',
    name: 'Chat',
    url: BILLING,
}
const REVENUECAT: App = {
    id: '3',
    bundleId: 'com.example.Vocab',
    sku: 'VQ',
    name: 'Vocab',
    url: 'https://api.revenuecat.com/hook/secret',
}
const NO_URL: App = {
    id: '4',
    bundleId: 'com.example.Typing',
    sku: 'MY',
    name: 'Typing',
}

const HEADER = [
    'Provider',
    'Provider Country',
    'SKU',
    'Developer',
    'Title',
    'Version',
    'Product Type Identifier',
    'Units',
    'Developer Proceeds',
    'Begin Date',
    'End Date',
    'Customer Currency',
    'Country Code',
    'Currency of Proceeds',
    'Apple Identifier',
    'Customer Price',
    'Promo Code',
    'Parent Identifier',
    'Subscription',
    'Period',
    'Category',
].join('\t')

function salesRow(fields: {
    sku: string
    parent?: string
    type: string
    units: number
    proceeds: number
    currency: string
    subscription?: string
    period?: string
}) {
    const cells: Record<string, string> = {
        SKU: fields.sku,
        'Product Type Identifier': fields.type,
        Units: String(fields.units),
        'Developer Proceeds': String(fields.proceeds),
        'Currency of Proceeds': fields.currency,
        'Parent Identifier': fields.parent ?? '',
        Subscription: fields.subscription ?? '',
        Period: fields.period ?? '',
    }
    return HEADER.split('\t')
        .map(column => cells[column] ?? '')
        .join('\t')
}

type Routes = {
    apps?: App[]
    sales?: Record<string, string[]>
    /** Report days whose download fails with a server error. */
    salesErrors?: string[]
    testAttempts?: Record<string, { sendAttemptResult: string }[][]>
    history?: Record<
        string,
        { sendAttempts: { sendAttemptResult: string }[] }[]
    >
    /** HTTP statuses the history answers with per bundle ID, one per request, before succeeding. */
    historyErrors?: Record<string, number[]>
    /** HTTP statuses the app list answers with, one per request, before succeeding. */
    appsErrors?: number[]
    /** HTTP status a test notification request answers with, per bundle ID. */
    testRequestErrors?: Record<string, number>
}

/** A fake of the two Apple APIs. Records every request it sees. */
function mockApple(routes: Routes) {
    const requests: { method: string; url: URL; bid?: string }[] = []
    const polls = new Map<string, number>()
    const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
            status,
            headers: { 'Content-Type': 'application/json' },
        })

    vi.stubGlobal(
        'fetch',
        // biome-ignore lint/suspicious/useAwait: stands in for fetch, which returns a promise
        async (input: string | URL, init: RequestInit = {}) => {
            const url = new URL(input)
            const auth = new Headers(init.headers).get('Authorization') ?? ''
            const claims = JSON.parse(
                Buffer.from(auth.split('.')[1] ?? '', 'base64url').toString() ||
                    '{}',
            ) as { bid?: string }
            requests.push({
                method: init.method ?? 'GET',
                url,
                bid: claims.bid,
            })

            if (url.pathname === '/v1/apps') {
                const error = routes.appsErrors?.shift()
                if (error) return json({ errors: [{ status: error }] }, error)
                return json({
                    data: (routes.apps ?? []).map(app => ({
                        id: app.id,
                        attributes: {
                            bundleId: app.bundleId,
                            sku: app.sku,
                            name: app.name,
                            subscriptionStatusUrl: app.url ?? null,
                        },
                    })),
                })
            }
            if (url.pathname === '/v1/salesReports') {
                const day = url.searchParams.get('filter[reportDate]') ?? ''
                if (routes.salesErrors?.includes(day))
                    return json({ errors: [{ status: '500' }] }, 500)
                const lines = routes.sales?.[day]
                if (!lines)
                    return json(
                        { errors: [{ status: '404', code: 'NOT_FOUND' }] },
                        404,
                    )
                return new Response(gzipSync([HEADER, ...lines].join('\n')))
            }
            if (
                url.pathname === '/inApps/v1/notifications/test' &&
                init.method === 'POST'
            ) {
                const error = routes.testRequestErrors?.[claims.bid ?? '']
                if (error) return json({ errorCode: error }, error)
                return json({ testNotificationToken: `token-${claims.bid}` })
            }
            if (url.pathname.startsWith('/inApps/v1/notifications/test/')) {
                const bid = claims.bid ?? ''
                const poll = polls.get(bid) ?? 0
                polls.set(bid, poll + 1)
                const attempts =
                    routes.testAttempts?.[bid]?.[poll] ??
                    routes.testAttempts?.[bid]?.at(-1) ??
                    []
                return attempts.length === 0
                    ? json({}, 404)
                    : json({ sendAttempts: attempts })
            }
            if (url.pathname === '/inApps/v1/notifications/history') {
                const error = routes.historyErrors?.[claims.bid ?? '']?.shift()
                if (error) return json({ errorCode: error }, error)
                return json({
                    notificationHistory:
                        routes.history?.[claims.bid ?? ''] ?? [],
                    hasMore: false,
                })
            }
            return json({ error: 'unexpected request' }, 500)
        },
    )
    return requests
}

afterEach(() => {
    vi.unstubAllGlobals()
})

describe('sales report parsing', () => {
    it('totals proceeds per row and attributes in-app products to their app', () => {
        const rows = parseSalesReport(
            [
                HEADER,
                salesRow({
                    sku: 'CH.year',
                    parent: 'CH',
                    type: 'IAY',
                    units: 2,
                    proceeds: 20.5,
                    currency: 'EUR',
                    subscription: 'New',
                    period: '1 Year',
                }),
                salesRow({
                    sku: 'MY',
                    type: '1F',
                    units: 5,
                    proceeds: 0,
                    currency: 'USD',
                }),
                salesRow({
                    sku: 'CH.month',
                    parent: 'CH',
                    type: 'IAY',
                    units: -1,
                    proceeds: 3,
                    currency: 'USD',
                    subscription: 'Renewal',
                    period: '1 Month',
                }),
            ].join('\n'),
        )
        expect(rows).toEqual([
            {
                parentSku: 'CH',
                productSku: 'CH.year',
                productType: 'IAY',
                subscription: 'New',
                period: '1 Year',
                currency: 'EUR',
                units: 2,
                proceeds: 41,
            },
            {
                parentSku: 'MY',
                productSku: 'MY',
                productType: '1F',
                subscription: '',
                period: '',
                currency: 'USD',
                units: 5,
                proceeds: 0,
            },
            {
                parentSku: 'CH',
                productSku: 'CH.month',
                productType: 'IAY',
                subscription: 'Renewal',
                period: '1 Month',
                currency: 'USD',
                units: -1,
                proceeds: -3,
            },
        ])
    })
})

describe('sales report import', () => {
    const params = {
        concurrency: 2,
        backfillDays: 5,
        maxAgeDays: 3,
        maxDaysWithoutSales: 5,
    }

    it('downloads a few reports at a time, and keeps what it imported when one fails', async () => {
        const db = createTestD1()
        let active = 0
        let mostActive = 0
        mockApple({ salesErrors: ['2026-11-06'] })
        const appleFetch = globalThis.fetch
        vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
            active++
            mostActive = Math.max(mostActive, active)
            await new Promise(resolve => setTimeout(resolve, 5))
            try {
                return await appleFetch(...args)
            } finally {
                active--
            }
        })

        await expect(
            salesReportsKind.run(
                { ...params, backfillDays: 10, concurrency: 3 },
                context(db),
            ),
        ).rejects.toThrow()
        // Downloads ran in parallel, never more than the concurrency allows.
        expect(mostActive).toBe(3)
        const days = db
            .query('SELECT date FROM app_store_sales_days ORDER BY date')
            .map(row => (row as { date: string }).date)
        expect(days).toContain('2026-11-07')
        expect(days).not.toContain('2026-11-06')

        // The next run picks up the missing days.
        mockApple({})
        await salesReportsKind.run(
            { ...params, backfillDays: 10, concurrency: 3 },
            context(db),
        )
        expect(
            db.query('SELECT COUNT(*) AS days FROM app_store_sales_days'),
        ).toEqual([{ days: 8 }])
    })

    it('backfills on the first run, records days without sales, and skips unpublished days', async () => {
        const db = createTestD1()
        mockApple({
            sales: {
                '2026-11-08': [
                    salesRow({
                        sku: 'CH.year',
                        parent: 'CH',
                        type: 'IAY',
                        units: 1,
                        proceeds: 30,
                        currency: 'EUR',
                        subscription: 'New',
                        period: '1 Year',
                    }),
                    salesRow({
                        sku: 'CH.year',
                        parent: 'CH',
                        type: 'IAY',
                        units: 1,
                        proceeds: 30,
                        currency: 'EUR',
                        subscription: 'New',
                        period: '1 Year',
                    }),
                ],
                '2026-11-09': [
                    salesRow({
                        sku: 'CH.month',
                        parent: 'CH',
                        type: 'IAY',
                        units: 3,
                        proceeds: 4,
                        currency: 'USD',
                        subscription: 'Renewal',
                        period: '1 Month',
                    }),
                ],
            },
        })

        const outcome = await salesReportsKind.run(params, context(db))
        expect(outcome).toMatchObject({
            status: 'pass',
            message: 'Sales imported through 2026-11-09',
        })
        // 11-06 and 11-07 had no report and are old enough to count as "no sales"; 11-10 isn't published yet.
        expect(
            db.query(
                'SELECT date, rows FROM app_store_sales_days ORDER BY date',
            ),
        ).toEqual([
            { date: '2026-11-06', rows: 0 },
            { date: '2026-11-07', rows: 0 },
            { date: '2026-11-08', rows: 1 },
            { date: '2026-11-09', rows: 1 },
        ])
        expect(
            db.query(
                'SELECT date, parent_sku, units, proceeds FROM app_store_sales ORDER BY date',
            ),
        ).toEqual([
            { date: '2026-11-08', parent_sku: 'CH', units: 2, proceeds: 60 },
            { date: '2026-11-09', parent_sku: 'CH', units: 3, proceeds: 12 },
        ])
    })

    it('fails when reports stop arriving or show no sales for days', async () => {
        const db = createTestD1()
        mockApple({ sales: {} })
        // Nothing but "no report" answers: the reports most likely stopped.
        expect(
            await salesReportsKind.run(
                { ...params, backfillDays: 10 },
                context(db),
            ),
        ).toMatchObject({
            status: 'fail',
            message: 'No sales in any imported report',
        })

        const sale = salesRow({
            sku: 'CH.month',
            parent: 'CH',
            type: 'IAY',
            units: 1,
            proceeds: 4,
            currency: 'USD',
            subscription: 'Renewal',
            period: '1 Month',
        })
        mockApple({ sales: { '2026-11-12': [sale] } })
        const fourDaysLater = { ...context(db), now: NOW + 4 * 86_400_000 }
        expect(await salesReportsKind.run(params, fourDaysLater)).toMatchObject(
            { status: 'pass' },
        )

        mockApple({ sales: {} })
        const tenDaysLater = { ...context(db), now: NOW + 10 * 86_400_000 }
        expect(await salesReportsKind.run(params, tenDaysLater)).toMatchObject({
            status: 'fail',
            message: 'No sales in any report since 2026-11-12',
        })
    })
})

describe('notification setup', () => {
    it('names the receiver as configured, or by its URL host', () => {
        expect(
            receiverName({ notificationUrl: BILLING, receiver: 'billing' }),
        ).toBe('billing')
        expect(receiverName({ notificationUrl: BILLING })).toBe(
            'billing.example.com',
        )
    })

    const params = {
        notificationUrl: BILLING,
        receiver: 'billing',
        ignoreApps: [],
        subscriptionWindowDays: 30,
    }

    it('reports the apps that send to billing', async () => {
        const db = createTestD1()
        mockApple({ apps: [KEYBOARD, CHAT, REVENUECAT, NO_URL] })
        const outcome = await notificationSetupKind.run(params, context(db))
        expect(outcome).toMatchObject({
            status: 'pass',
            message: '2 apps send notifications to billing',
            components: [
                { name: 'Keyboard', status: 'pass' },
                { name: 'Chat', status: 'pass' },
            ],
        })
        // The RevenueCat webhook URL is never stored or reported.
        expect(JSON.stringify(outcome)).not.toContain('revenuecat')
        expect(
            JSON.stringify(db.query('SELECT * FROM app_store_apps')),
        ).not.toContain('revenuecat')
    })

    it('flags an app that stops sending to billing, until it is fixed or ignored', async () => {
        const db = createTestD1()
        mockApple({ apps: [KEYBOARD, CHAT] })
        await notificationSetupKind.run(params, context(db))

        mockApple({ apps: [KEYBOARD, { ...CHAT, url: undefined }] })
        const broken = await notificationSetupKind.run(params, context(db))
        expect(broken).toMatchObject({
            status: 'fail',
            message: 'Chat no longer sends notifications to billing',
        })
        // Still flagged the next day: remembering is sticky.
        expect(
            (await notificationSetupKind.run(params, context(db))).status,
        ).toBe('fail')
        expect(
            (
                await notificationSetupKind.run(
                    { ...params, ignoreApps: ['com.example.Chat'] },
                    context(db),
                )
            ).status,
        ).toBe('pass')

        mockApple({ apps: [KEYBOARD, CHAT] })
        expect(
            (await notificationSetupKind.run(params, context(db))).status,
        ).toBe('pass')
    })

    it('flags an app that sold subscriptions but has no notification URL, not one with plain in-app purchases', async () => {
        const db = createTestD1()
        db.query(
            "INSERT INTO app_store_sales VALUES ('2026-11-01', 'MY', 'MY.pro', 'IA1', '', '', 'USD', 3, 6), ('2026-11-02', 'VQ', 'VQ.year', 'IAY', 'New', '1 Year', 'USD', 1, 20)",
        )
        mockApple({ apps: [KEYBOARD, REVENUECAT, NO_URL] })
        expect(
            (await notificationSetupKind.run(params, context(db))).status,
        ).toBe('pass')

        db.query(
            "INSERT INTO app_store_sales VALUES ('2026-11-03', 'MY', 'MY.sub', 'IAY', 'New', '1 Month', 'USD', 1, 3)",
        )
        expect(
            await notificationSetupKind.run(params, context(db)),
        ).toMatchObject({
            status: 'fail',
            message:
                'Typing sells subscriptions but has no App Store notification URL',
        })
    })

    it('reports an unreadable app list apart from setup problems', async () => {
        const db = createTestD1()
        mockApple({ apps: [KEYBOARD], appsErrors: [500, 500] })
        expect(
            await notificationSetupKind.run(params, context(db)),
        ).toMatchObject({
            status: 'fail',
            message: 'Listing App Store apps failed with HTTP 500',
            metrics: { misconfigured: 0, unreadable: 1 },
        })
    })
})

describe('test notifications', () => {
    const params = {
        notificationUrl: BILLING,
        receiver: 'billing',
        waitSeconds: 1,
        pollSeconds: 0.01,
    }

    it('passes when Apple delivered the test notification for every app', async () => {
        const db = createTestD1()
        const requests = mockApple({
            apps: [KEYBOARD, CHAT, REVENUECAT],
            testAttempts: {
                'com.example.Keyboard': [
                    [],
                    [{ sendAttemptResult: 'SUCCESS' }],
                ],
                'com.example.Chat': [[{ sendAttemptResult: 'SUCCESS' }]],
            },
        })
        const outcome = await testNotificationsKind.run(params, context(db))
        expect(outcome).toMatchObject({
            status: 'pass',
            message: 'All 2 test notifications delivered',
        })
        // Test notifications were requested only for the apps that send to billing.
        expect(
            requests
                .filter(r => r.method === 'POST')
                .map(r => r.bid)
                .sort(),
        ).toEqual(['com.example.Chat', 'com.example.Keyboard'])
    })

    it('names the app whose test notification failed', async () => {
        const db = createTestD1()
        mockApple({
            apps: [KEYBOARD, CHAT],
            testAttempts: {
                'com.example.Keyboard': [[{ sendAttemptResult: 'SUCCESS' }]],
                'com.example.Chat': [[{ sendAttemptResult: 'TIMED_OUT' }]],
            },
        })
        expect(
            await testNotificationsKind.run(params, context(db)),
        ).toMatchObject({
            status: 'fail',
            message: 'Chat: Delivery failed: TIMED_OUT',
            metrics: { failed: 1, unreadable: 0 },
        })
    })

    it('fails when Apple makes no attempt in time', async () => {
        const db = createTestD1()
        mockApple({ apps: [KEYBOARD] })
        expect(
            await testNotificationsKind.run(
                { ...params, waitSeconds: 0.05 },
                context(db),
            ),
        ).toMatchObject({
            status: 'fail',
            message: 'Keyboard: Apple made no delivery attempt in time',
            // billing being down still gets an attempt, which fails; no attempt at all
            // means Apple's queue is stuck.
            metrics: { failed: 0, unreadable: 1 },
        })
    })

    it("reports Apple's API failing apart from failed deliveries", async () => {
        const db = createTestD1()
        mockApple({
            apps: [KEYBOARD, CHAT],
            testAttempts: {
                'com.example.Keyboard': [[{ sendAttemptResult: 'SUCCESS' }]],
            },
            testRequestErrors: { 'com.example.Chat': 500 },
        })
        expect(
            await testNotificationsKind.run(params, context(db)),
        ).toMatchObject({
            status: 'fail',
            message:
                'Chat: Requesting a test notification failed with HTTP 500',
            metrics: { failed: 0, unreadable: 1 },
        })

        mockApple({ apps: [CHAT], appsErrors: [500, 500] })
        expect(
            await testNotificationsKind.run(params, context(db)),
        ).toMatchObject({
            status: 'fail',
            message: 'Listing App Store apps failed with HTTP 500',
            metrics: { failed: 0, unreadable: 1 },
        })
    })

    it('counts no app sending to billing as a failure', async () => {
        const db = createTestD1()
        mockApple({ apps: [REVENUECAT] })
        expect(
            await testNotificationsKind.run(params, context(db)),
        ).toMatchObject({
            status: 'fail',
            message: 'No app sends notifications to billing',
            metrics: { failed: 1, unreadable: 0 },
        })
    })
})

describe('undelivered notifications', () => {
    const params = {
        notificationUrl: BILLING,
        receiver: 'billing',
        within: '24h' as const,
        minFailedAttempts: 2,
    }

    it("tolerates a notification waiting for Apple's retry, and fails after repeated failures", async () => {
        const db = createTestD1()
        mockApple({
            apps: [KEYBOARD, CHAT],
            history: {
                'com.example.Chat': [
                    { sendAttempts: [{ sendAttemptResult: 'TIMED_OUT' }] },
                ],
            },
        })
        expect(
            await undeliveredNotificationsKind.run(params, context(db)),
        ).toMatchObject({
            status: 'pass',
            components: [
                { name: 'Keyboard', status: 'pass' },
                {
                    name: 'Chat',
                    status: 'pass',
                    message: "1 awaiting Apple's retry",
                },
            ],
        })

        mockApple({
            apps: [KEYBOARD, CHAT],
            history: {
                'com.example.Chat': [
                    {
                        sendAttempts: [
                            { sendAttemptResult: 'TIMED_OUT' },
                            { sendAttemptResult: 'NO_RESPONSE' },
                        ],
                    },
                ],
            },
        })
        expect(
            await undeliveredNotificationsKind.run(params, context(db)),
        ).toMatchObject({
            status: 'fail',
            message: 'Chat: 1 undelivered after 2+ attempts',
            metrics: { undelivered: 1, unreadable: 0 },
        })
    })

    it('retries a failed history read once', async () => {
        const db = createTestD1()
        const requests = mockApple({
            apps: [CHAT],
            historyErrors: { 'com.example.Chat': [503] },
        })
        expect(
            await undeliveredNotificationsKind.run(params, context(db)),
        ).toMatchObject({
            status: 'pass',
            metrics: { undelivered: 0, unreadable: 0 },
        })
        expect(
            requests.filter(
                request =>
                    request.url.pathname === '/inApps/v1/notifications/history',
            ),
        ).toHaveLength(2)
    })

    it('reports an unreadable history apart from undelivered notifications', async () => {
        const db = createTestD1()
        mockApple({
            apps: [KEYBOARD, CHAT],
            historyErrors: { 'com.example.Chat': [503, 503] },
        })
        expect(
            await undeliveredNotificationsKind.run(params, context(db)),
        ).toMatchObject({
            status: 'fail',
            message:
                'Chat: Reading the notification history failed with HTTP 503',
            metrics: { undelivered: 0, unreadable: 1 },
        })

        mockApple({ apps: [CHAT], appsErrors: [500, 500] })
        expect(
            await undeliveredNotificationsKind.run(params, context(db)),
        ).toMatchObject({
            status: 'fail',
            message: 'Listing App Store apps failed with HTTP 500',
            metrics: { undelivered: 0, unreadable: 1 },
        })
    })

    it('gives up on a request that takes too long and tries once more', async () => {
        const db = createTestD1()
        const timeoutMs = READ_REQUESTS.timeoutMs
        READ_REQUESTS.timeoutMs = 50
        let calls = 0
        vi.stubGlobal(
            'fetch',
            (_input: string | URL, init: RequestInit = {}) => {
                calls++
                return new Promise<Response>((_resolve, reject) => {
                    init.signal?.addEventListener('abort', () =>
                        reject(init.signal?.reason),
                    )
                })
            },
        )
        try {
            expect(
                await undeliveredNotificationsKind.run(params, context(db)),
            ).toMatchObject({
                status: 'fail',
                message: 'Listing App Store apps timed out',
                metrics: { unreadable: 1 },
            })
            expect(calls).toBe(2)
        } finally {
            READ_REQUESTS.timeoutMs = timeoutMs
        }
    })
})
