import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    type HealthReport,
    healthCheckKind,
    type ServiceBindingName,
} from '../src/worker/monitoring/checks/health.ts'
import {
    reachability,
    reachabilityKind,
} from '../src/worker/monitoring/checks/reachability.ts'
import {
    anyOf,
    consecutiveFailures,
    describeCondition,
    type EvaluationContext,
    evaluate,
    failureRate,
    metric,
    not,
} from '../src/worker/monitoring/conditions.ts'
import {
    defineMonitoring,
    type MonitoringConfig,
} from '../src/worker/monitoring/config.ts'
import { email, rule, service } from '../src/worker/monitoring/definitions.ts'
import { composeAlert } from '../src/worker/monitoring/notify/email.ts'
import { monitoring } from './fixtures/monitoring.ts'

function context(
    overrides: Partial<EvaluationContext> = {},
): EvaluationContext {
    return {
        now: 0,
        outcome: { status: 'fail', message: 'nope' },
        consecutiveFailures: 0,
        consecutivePasses: 0,
        history: async () => [],
        ...overrides,
    }
}

describe('conditions', () => {
    it('not', async () => {
        const failed = metric('failed', { above: 0 })
        const run = (metrics?: Record<string, number>) =>
            context({ outcome: { status: 'fail', message: 'nope', metrics } })
        expect(await evaluate(not(failed), run({ failed: 1 }))).toBe(false)
        expect(await evaluate(not(failed), run({ failed: 0 }))).toBe(true)
        // A run without the metric doesn't fire `metric`, so it fires `not`.
        expect(await evaluate(not(failed), run())).toBe(true)
        expect(describeCondition(not(failed))).toBe('not (failed above 0)')
    })

    it('consecutiveFailures', async () => {
        expect(
            await evaluate(
                consecutiveFailures(3),
                context({ consecutiveFailures: 2 }),
            ),
        ).toBe(false)
        expect(
            await evaluate(
                consecutiveFailures(3),
                context({ consecutiveFailures: 3 }),
            ),
        ).toBe(true)
    })

    it('failureRate needs enough runs', async () => {
        const runs = (statuses: ('pass' | 'fail')[]) => async () =>
            statuses.map((status, i) => ({ ranAt: i, status }))
        const condition = failureRate({ within: '15m', above: 0.5, minRuns: 4 })
        expect(
            await evaluate(
                condition,
                context({ history: runs(['fail', 'fail', 'fail']) }),
            ),
        ).toBe(false)
        expect(
            await evaluate(
                condition,
                context({ history: runs(['fail', 'fail', 'fail', 'pass']) }),
            ),
        ).toBe(true)
        expect(
            await evaluate(
                condition,
                context({ history: runs(['fail', 'fail', 'pass', 'pass']) }),
            ),
        ).toBe(false)
    })

    it('metric compares the latest run', async () => {
        const slow = metric('latencyMs', { above: 1000 })
        const outcome = (latencyMs: number) => ({
            status: 'pass' as const,
            message: '',
            metrics: { latencyMs },
        })
        expect(await evaluate(slow, context({ outcome: outcome(1500) }))).toBe(
            true,
        )
        expect(await evaluate(slow, context({ outcome: outcome(200) }))).toBe(
            false,
        )
        expect(await evaluate(slow, context())).toBe(false)
    })

    it('combines conditions', async () => {
        const condition = anyOf(
            consecutiveFailures(5),
            metric('latencyMs', { above: 1000 }),
        )
        expect(
            await evaluate(condition, context({ consecutiveFailures: 5 })),
        ).toBe(true)
        expect(describeCondition(condition)).toBe(
            'failed 5 times in a row, or latencyMs above 1000',
        )
    })
})

describe('configuration', () => {
    const base: MonitoringConfig = {
        dashboardUrl: 'https://sauron.example.com',
        defaults: {
            rules: [rule('down', consecutiveFailures(3), 'critical')],
            resolveAfter: 3,
            remindEvery: '24h',
            timeout: '10s',
        },
        notify: [
            email({
                from: { email: 'a@example.com', name: 'Sauron' },
                to: ['b@example.com'],
            }),
        ],
        services: [],
    }
    const check = (id: string, overrides = {}) =>
        reachability(id, {
            url: 'https://example.com',
            expectStatus: 200,
            every: '1m',
            ...overrides,
        })

    it('cascades settings from defaults to services to checks', () => {
        const { checks } = defineMonitoring({
            ...base,
            services: [
                service('a', {
                    name: 'A',
                    resolveAfter: 5,
                    checks: [
                        check('inherits'),
                        check('overrides', {
                            resolveAfter: 1,
                            remindEvery: null,
                            timeout: '2s',
                        }),
                    ],
                }),
            ],
        })
        expect(
            checks.map(c => [
                c.checkId,
                c.rules[0]?.resolveAfter,
                c.rules[0]?.remindEveryMs,
                c.timeoutMs,
            ]),
        ).toEqual([
            ['inherits', 5, 86_400_000, 10_000],
            ['overrides', 1, null, 2_000],
        ])
    })

    it('reports every problem at once', () => {
        expect(() =>
            defineMonitoring({
                ...base,
                notify: [],
                services: [
                    service('Bad ID', { name: 'Bad', checks: [] }),
                    service('dup', {
                        name: 'Dup',
                        checks: [check('x'), check('x')],
                    }),
                    service('dup', {
                        name: 'Dup again',
                        checks: [
                            check('y', {
                                rules: [
                                    rule(
                                        'r',
                                        consecutiveFailures(0),
                                        'warning',
                                    ),
                                ],
                            }),
                        ],
                    }),
                ],
            }),
        ).toThrow(
            [
                'Invalid monitoring configuration:',
                '- notify: needs at least one channel',
                '- services.Bad ID: invalid ID',
                '- services.dup.x: duplicate check ID',
                '- services.dup: duplicate service ID',
                '- services.dup.y.rules.r: consecutiveFailures needs a whole number of at least 1',
            ].join('\n'),
        )
    })
})

describe('reachability check', () => {
    afterEach(() => {
        vi.unstubAllGlobals()
    })

    const run = (expectStatus: number | number[]) =>
        reachabilityKind.run(
            { url: 'https://example.com/', expectStatus },
            { env: {} as Env, signal: new AbortController().signal, now: 0 },
        )

    it('passes on the expected status', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response('Unauthorized', { status: 401 })),
        )
        expect(await run(401)).toMatchObject({
            status: 'pass',
            message: 'HTTP 401',
        })
        expect(await run([200, 401])).toMatchObject({ status: 'pass' })
    })

    it('fails on any other status, without a changing timing in the message', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response('Bad gateway', { status: 502 })),
        )
        expect(await run(401)).toMatchObject({
            status: 'fail',
            message: 'Expected HTTP 401, got 502',
        })
    })

    it('fails when the request does not complete', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () =>
                Promise.reject(
                    new DOMException(
                        'The operation timed out.',
                        'TimeoutError',
                    ),
                ),
            ),
        )
        expect(await run(401)).toEqual({
            status: 'fail',
            message: 'Request failed: timed out',
        })
    })

    it('sends extra headers and checks the content type and body', async () => {
        const fetchMock = vi.fn(
            async (_url: string, _init: RequestInit) =>
                new Response('[{"bundleId":"a"}]', {
                    headers: {
                        'Content-Type': 'application/json; charset=utf-8',
                    },
                }),
        )
        vi.stubGlobal('fetch', fetchMock)
        const check = (overrides: Record<string, string>) =>
            reachabilityKind.run(
                {
                    url: 'https://api.example.com/promotions.json',
                    expectStatus: 200,
                    headers: { 'X-Bundle-Id': 'co.example.App' },
                    ...overrides,
                },
                {
                    env: {} as Env,
                    signal: new AbortController().signal,
                    now: 0,
                },
            )
        expect(
            await check({
                expectContentType: 'application/json',
                expectBodyIncludes: '"bundleId"',
            }),
        ).toMatchObject({ status: 'pass', message: 'HTTP 200' })
        expect(fetchMock.mock.calls[0]?.[1].headers).toMatchObject({
            'X-Bundle-Id': 'co.example.App',
        })
        expect(await check({ expectContentType: 'text/html' })).toMatchObject({
            status: 'fail',
            message: 'Expected text/html, got application/json',
        })
        expect(await check({ expectBodyIncludes: '"trackId"' })).toMatchObject({
            status: 'fail',
            message: `HTTP 200, but the response doesn't contain "trackId"`,
        })
    })

    it('does not follow redirects', async () => {
        const fetchMock = vi.fn(
            async (_url: string, _init: RequestInit) =>
                new Response(null, { status: 301 }),
        )
        vi.stubGlobal('fetch', fetchMock)
        await run(301)
        expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
            redirect: 'manual',
            method: 'GET',
        })
    })
})

describe('alert email', () => {
    const check = monitoring.checks[0]
    if (!check) throw new Error('No checks configured')
    const incident = {
        id: 'i1',
        checkKey: check.key,
        serviceId: check.serviceId,
        ruleId: 'down',
        severity: 'critical' as const,
        status: 'open' as const,
        openedAt: Date.UTC(2026, 10, 11, 12, 0),
        resolvedAt: null,
        lastFailureAt: 0,
        lastMessage: 'Expected HTTP 404, got <502>',
        clearStreak: 0,
        lastNotifiedAt: null,
        pendingNotification: 'opened' as const,
        resolvedBy: null,
        resolution: null,
        held: false,
    }

    it('describes the incident and escapes check messages in HTML', () => {
        const alert = composeAlert({
            type: 'opened',
            incident,
            check,
            rule: check.rules[0],
            dashboardUrl: 'https://sauron.example.com',
            now: incident.openedAt + 5 * 60_000,
        })
        expect(alert.subject).toBe(
            '[CRITICAL] Billing: Public endpoint is failing',
        )
        expect(alert.text).toContain(
            'Latest result: Expected HTTP 404, got <502>',
        )
        expect(alert.text).toContain('Open for: 5 min')
        expect(alert.html).toContain('got &lt;502&gt;')
        expect(alert.html).not.toContain('<502>')
    })

    it('names the incident by number and links to it', () => {
        const alert = composeAlert({
            type: 'opened',
            incident: { ...incident, number: 12 },
            check,
            rule: check.rules[0],
            dashboardUrl: 'https://sauron.example.com',
            now: incident.openedAt,
        })
        expect(alert.subject).toBe(
            '[CRITICAL #12] Billing: Public endpoint is failing',
        )
        expect(alert.text).toContain(
            'Incident: https://sauron.example.com/incidents/12',
        )
        expect(alert.html).toContain(
            'href="https://sauron.example.com/incidents/12"',
        )
        expect(alert.html).toContain('Open incident #12')
    })

    it('says so when an incident recovered before its alert went out', () => {
        const alert = composeAlert({
            type: 'resolved',
            incident: {
                ...incident,
                status: 'resolved',
                resolvedAt: incident.openedAt + 90 * 60_000,
            },
            check,
            rule: check.rules[0],
            dashboardUrl: 'https://sauron.example.com',
            now: 0,
        })
        expect(alert.subject).toBe(
            '[RESOLVED] Billing: Public endpoint recovered',
        )
        expect(alert.text).toContain(
            'recovered before the alert could be delivered',
        )
        expect(alert.text).toContain('Duration: 1 h 30 min')
    })
})

describe('alert email for a titled rule', () => {
    it('names the problem instead of saying the check is failing', () => {
        const check = monitoring.checks.find(c => c.key === 'chat/ai-spend')
        const spendRule = check?.rules.find(
            r => r.id === 'spend-over-half-of-proceeds',
        )
        if (!check || !spendRule) throw new Error('No spend check configured')
        const incident = {
            id: 'i2',
            checkKey: check.key,
            serviceId: check.serviceId,
            ruleId: spendRule.id,
            severity: 'notice' as const,
            status: 'open' as const,
            openedAt: 0,
            resolvedAt: null,
            lastFailureAt: 0,
            lastMessage: '198% of proceeds over 30 days',
            clearStreak: 0,
            lastNotifiedAt: null,
            pendingNotification: 'opened' as const,
            resolvedBy: null,
            resolution: null,
            held: false,
        }
        const opened = composeAlert({
            type: 'opened',
            incident,
            check,
            rule: spendRule,
            dashboardUrl: 'https://sauron.example.com',
            now: 0,
        })
        expect(opened.subject).toBe(
            '[NOTICE] Chat gateway: AI spend is over half of App Store proceeds (30 days)',
        )
        // A notice says it isn't an outage, and that no reminders follow.
        expect(spendRule.severity).toBe('notice')
        expect(spendRule.remindEveryMs).toBeNull()
        expect(opened.text).toContain(
            'This is a notice: no service is affected. The next email comes when it ends.',
        )
        const resolved = composeAlert({
            type: 'resolved',
            incident: {
                ...incident,
                status: 'resolved',
                resolvedAt: 1,
                lastNotifiedAt: 0,
            },
            check,
            rule: spendRule,
            dashboardUrl: 'https://sauron.example.com',
            now: 1,
        })
        expect(resolved.subject).toBe(
            '[RESOLVED] Chat gateway: AI spend is over half of App Store proceeds (30 days)',
        )
        expect(resolved.text).toContain('Resolved, no longer the case')
    })
})

describe('health check', () => {
    const run = (target: unknown) =>
        healthCheckKind.run(
            { binding: 'BILLING_HEALTH' as ServiceBindingName },
            {
                env: { BILLING_HEALTH: target } as unknown as Env,
                signal: new AbortController().signal,
                now: 0,
            },
        )
    const entrypoint = (report: HealthReport) => ({
        check: async () => report,
    })

    it('passes when the service reports every dependency healthy', async () => {
        const outcome = await run(
            entrypoint({
                ok: true,
                checks: [
                    { name: 'payments-db', ok: true, latencyMs: 4 },
                    { name: 'rate-limit-kv', ok: true, latencyMs: 2 },
                ],
            }),
        )
        expect(outcome).toMatchObject({
            status: 'pass',
            message: 'All 2 dependencies healthy',
            metrics: {
                'payments-db.latencyMs': 4,
                'rate-limit-kv.latencyMs': 2,
            },
            components: [
                { name: 'payments-db', status: 'pass', latencyMs: 4 },
                { name: 'rate-limit-kv', status: 'pass', latencyMs: 2 },
            ],
        })
    })

    it('names the failing dependencies', async () => {
        const outcome = await run(
            entrypoint({
                ok: false,
                checks: [
                    {
                        name: 'payments-db',
                        ok: false,
                        latencyMs: 30,
                        error: 'D1_ERROR: unavailable',
                    },
                    { name: 'rate-limit-kv', ok: true, latencyMs: 2 },
                ],
            }),
        )
        expect(outcome).toMatchObject({
            status: 'fail',
            message: 'payments-db: D1_ERROR: unavailable',
            components: [
                {
                    name: 'payments-db',
                    status: 'fail',
                    latencyMs: 30,
                    message: 'D1_ERROR: unavailable',
                },
                { name: 'rate-limit-kv', status: 'pass', latencyMs: 2 },
            ],
        })
    })

    it('fails when the call itself fails, or the binding is missing', async () => {
        expect(
            await run({
                check: () => Promise.reject(new Error('Entrypoint not found')),
            }),
        ).toEqual({
            status: 'fail',
            message: 'Health check call failed: Entrypoint not found',
        })
        expect(await run(undefined)).toEqual({
            status: 'fail',
            message: 'Service binding BILLING_HEALTH is missing',
        })
    })
})
