import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveIncident } from '../src/worker/incidents.ts'
import { reachability } from '../src/worker/monitoring/checks/reachability.ts'
import type { CheckOutcome } from '../src/worker/monitoring/checks/types.ts'
import {
    consecutiveFailures,
    failureRate,
} from '../src/worker/monitoring/conditions.ts'
import {
    defineMonitoring,
    type MonitoringConfig,
} from '../src/worker/monitoring/config.ts'
import { email, rule, service } from '../src/worker/monitoring/definitions.ts'
import {
    type Notification,
    type RunOptions,
    runChecks,
} from '../src/worker/monitoring/engine.ts'
import { D1Store, emptyChanges } from '../src/worker/monitoring/store.ts'
import { buildOverview } from '../src/worker/overview.ts'
import { createTestD1, type TestD1 } from './helpers/d1.ts'

const MINUTE = 60_000
const START = Date.UTC(2026, 10, 11, 12, 0)

const pass: CheckOutcome = {
    status: 'pass',
    message: 'HTTP 404',
    latencyMs: 40,
    metrics: { latencyMs: 40 },
}
const fail: CheckOutcome = {
    status: 'fail',
    message: 'Expected HTTP 404, got 502',
}

function config(overrides: Partial<MonitoringConfig> = {}): MonitoringConfig {
    return {
        dashboardUrl: 'https://sauron.example.com',
        defaults: {
            rules: [rule('down', consecutiveFailures(3), 'critical')],
            resolveAfter: 3,
            remindEvery: '24h',
            timeout: '1s',
        },
        notify: [
            email({
                from: { email: 'alerts@example.com', name: 'Sauron' },
                to: ['team@example.com'],
            }),
        ],
        services: [
            service('payments', {
                name: 'Payments',
                checks: [
                    reachability('reachability', {
                        name: 'Public endpoint',
                        url: 'https://billing.example.com/',
                        expectStatus: 404,
                        every: '1m',
                    }),
                ],
            }),
        ],
        ...overrides,
    }
}

type Harness = {
    db: TestD1
    sent: Notification[]
    /** Runs the 1m schedule once, a minute after the previous run, with the given outcome. */
    tick(
        outcome: CheckOutcome | (() => Promise<CheckOutcome>),
    ): ReturnType<typeof runChecks>
    failNextSends(count: number): void
    now(): number
}

function harness(monitoringConfig = config()): Harness {
    const db = createTestD1()
    const store = new D1Store(db)
    const sent: Notification[] = []
    let failures = 0
    let now = START - MINUTE
    let ids = 0
    const monitoring = defineMonitoring(monitoringConfig)

    const options = (run: () => Promise<CheckOutcome>): RunOptions => ({
        store,
        env: {} as Env,
        now: () => now,
        newId: () => `incident-${++ids}`,
        kinds: { reachability: { run } },
        notifier: {
            send: notification => {
                if (failures > 0) {
                    failures--
                    return Promise.reject(
                        new Error('Email Sending unavailable'),
                    )
                }
                sent.push(notification)
                return Promise.resolve()
            },
        },
    })

    return {
        db,
        sent,
        tick(outcome) {
            now += MINUTE
            const run =
                typeof outcome === 'function'
                    ? outcome
                    : () => Promise.resolve(outcome)
            return runChecks(monitoring, '1m', options(run))
        },
        failNextSends(count) {
            failures = count
        },
        now: () => now,
    }
}

describe('check engine', () => {
    let h: Harness
    beforeEach(() => {
        h = harness()
        vi.spyOn(console, 'error').mockImplementation(() => {})
    })

    it('records results and state without raising anything while healthy', async () => {
        await h.tick(pass)
        await h.tick(pass)

        expect(h.db.query('SELECT status, message FROM check_results')).toEqual(
            [
                { status: 'pass', message: 'HTTP 404' },
                { status: 'pass', message: 'HTTP 404' },
            ],
        )
        expect(
            h.db.query(
                'SELECT check_key, status, consecutive_passes FROM check_state',
            ),
        ).toEqual([
            {
                check_key: 'payments/reachability',
                status: 'pass',
                consecutive_passes: 2,
            },
        ])
        expect(h.db.query('SELECT * FROM incidents')).toEqual([])
        expect(h.sent).toEqual([])
    })

    it('opens an incident and alerts once, on the third failure in a row', async () => {
        await h.tick(fail)
        await h.tick(fail)
        expect(h.sent).toHaveLength(0)

        const third = await h.tick(fail)
        expect(third).toMatchObject({ opened: 1, notified: 1 })
        expect(h.sent.map(n => n.type)).toEqual(['opened'])
        expect(h.sent[0]?.incident).toMatchObject({
            severity: 'critical',
            lastMessage: fail.message,
        })

        await h.tick(fail)
        await h.tick(fail)
        expect(h.sent).toHaveLength(1)
        expect(
            h.db.query('SELECT status, pending_notification FROM incidents'),
        ).toEqual([{ status: 'open', pending_notification: null }])
    })

    it('numbers incidents in the order they open and keeps the number', async () => {
        for (let i = 0; i < 3; i++) await h.tick(fail)
        expect(h.sent[0]?.incident.number).toBe(1)
        for (let i = 0; i < 3; i++) await h.tick(pass)
        expect(h.sent[1]).toMatchObject({
            type: 'resolved',
            incident: { number: 1 },
        })
        for (let i = 0; i < 3; i++) await h.tick(fail)
        expect(h.sent[2]?.incident.number).toBe(2)
        expect(
            h.db.query('SELECT id, number FROM incidents ORDER BY number'),
        ).toEqual([
            { id: 'incident-1', number: 1 },
            { id: 'incident-2', number: 2 },
        ])
    })

    it('does not alert for failures that are not consecutive', async () => {
        for (const outcome of [fail, fail, pass, fail, fail, pass])
            await h.tick(outcome)
        expect(h.sent).toEqual([])
    })

    it('resolves after three passes in a row and sends a recovery notice', async () => {
        for (let i = 0; i < 3; i++) await h.tick(fail)
        await h.tick(pass)
        await h.tick(pass)
        expect(h.sent.map(n => n.type)).toEqual(['opened'])

        const recovered = await h.tick(pass)
        expect(recovered).toMatchObject({ resolved: 1 })
        expect(h.sent.map(n => n.type)).toEqual(['opened', 'resolved'])
        expect(h.db.query('SELECT status, resolved_at FROM incidents')).toEqual(
            [{ status: 'resolved', resolved_at: h.now() }],
        )
    })

    it('restarts the recovery count when the check fails again', async () => {
        for (let i = 0; i < 3; i++) await h.tick(fail)
        for (const outcome of [pass, pass, fail, pass, pass])
            await h.tick(outcome)
        expect(h.sent.map(n => n.type)).toEqual(['opened'])
        await h.tick(pass)
        expect(h.sent.map(n => n.type)).toEqual(['opened', 'resolved'])
    })

    it('keeps a failed alert pending and retries it on the next run', async () => {
        h.failNextSends(1)
        for (let i = 0; i < 3; i++) await h.tick(fail)
        expect(h.sent).toHaveLength(0)
        expect(
            h.db.query('SELECT pending_notification FROM incidents'),
        ).toEqual([{ pending_notification: 'opened' }])

        await h.tick(fail)
        expect(h.sent.map(n => n.type)).toEqual(['opened'])
        expect(
            h.db.query('SELECT type FROM incident_events ORDER BY id'),
        ).toEqual([
            { type: 'opened' },
            { type: 'notify_failed' },
            { type: 'notified' },
        ])
    })

    it('still sends the recovery notice if the incident resolves while its alert is pending', async () => {
        h.failNextSends(4)
        for (let i = 0; i < 3; i++) await h.tick(fail)
        for (let i = 0; i < 3; i++) await h.tick(pass)
        expect(h.sent).toHaveLength(0)
        await h.tick(pass)
        expect(h.sent.map(n => n.type)).toEqual(['resolved'])
        expect(h.sent[0]?.incident.lastNotifiedAt).toBeNull()
    })

    it('sends a reminder while an incident stays open', async () => {
        for (let i = 0; i < 3; i++) await h.tick(fail)
        // 24 hours of failures, one per minute.
        for (let i = 0; i < 24 * 60; i++) await h.tick(fail)
        expect(h.sent.map(n => n.type)).toEqual(['opened', 'reminder'])
    })

    it('sends no reminders for a notice, and records severity changes', async () => {
        const notice = harness(
            config({
                defaults: {
                    rules: [rule('down', consecutiveFailures(3), 'notice')],
                    resolveAfter: 3,
                    remindEvery: '24h',
                    timeout: '1s',
                },
            }),
        )
        for (let i = 0; i < 3; i++) await notice.tick(fail)
        for (let i = 0; i < 25 * 60; i++) await notice.tick(fail)
        expect(notice.sent.map(n => n.type)).toEqual(['opened'])

        // Opened as a warning before the rule was made a notice.
        notice.db.query("UPDATE incidents SET severity = 'warning'")
        await notice.tick(fail)
        expect(notice.db.query('SELECT severity FROM incidents')).toEqual([
            { severity: 'notice' },
        ])
        expect(
            notice.db.query(
                "SELECT message FROM incident_events WHERE type = 'changed'",
            ),
        ).toEqual([{ message: 'Severity changed from warning to notice' }])
        expect(notice.sent.map(n => n.type)).toEqual(['opened'])
    })

    it('keeps the incidents of a rule that does not notify off email', async () => {
        const quiet = (notify: boolean) =>
            config({
                defaults: {
                    rules: [
                        rule('down', consecutiveFailures(3), 'warning', {
                            notify,
                        }),
                    ],
                    resolveAfter: 3,
                    remindEvery: '1h',
                    timeout: '1s',
                },
            })
        const silent = harness(quiet(false))
        for (let i = 0; i < 3 + 61; i++) await silent.tick(fail)
        for (let i = 0; i < 3; i++) await silent.tick(pass)
        expect(silent.sent).toEqual([])
        expect(
            silent.db.query(
                'SELECT severity, status, pending_notification FROM incidents',
            ),
        ).toEqual([
            {
                severity: 'warning',
                status: 'resolved',
                pending_notification: null,
            },
        ])
        expect(
            silent.db.query('SELECT type FROM incident_events ORDER BY at'),
        ).toEqual([{ type: 'opened' }, { type: 'resolved' }])
    })

    it('still sends the recovery notice for an incident that alerted before its rule went quiet', async () => {
        const db = createTestD1()
        const store = new D1Store(db)
        const sent: Notification[] = []
        const run = (notify: boolean, outcome: CheckOutcome, at: number) =>
            runChecks(
                defineMonitoring(
                    config({
                        defaults: {
                            rules: [
                                rule(
                                    'down',
                                    consecutiveFailures(3),
                                    'warning',
                                    {
                                        notify,
                                    },
                                ),
                            ],
                            resolveAfter: 1,
                            remindEvery: null,
                            timeout: '1s',
                        },
                    }),
                ),
                '1m',
                {
                    store,
                    env: {} as Env,
                    kinds: { reachability: { run: async () => outcome } },
                    notifier: {
                        send: notification => {
                            sent.push(notification)
                            return Promise.resolve()
                        },
                    },
                    now: () => START + at,
                },
            )
        for (let i = 0; i < 3; i++) await run(true, fail, i)
        await run(false, pass, 3)
        expect(sent.map(n => n.type)).toEqual(['opened', 'resolved'])
    })

    it('resolves a quiet incident whose rule was removed without sending anything', async () => {
        const db = createTestD1()
        const store = new D1Store(db)
        const sent: Notification[] = []
        const base = {
            store,
            env: {} as Env,
            kinds: { reachability: { run: async () => fail } },
            notifier: {
                send: (notification: Notification) => {
                    sent.push(notification)
                    return Promise.resolve()
                },
            },
        }
        const withRules = (rules: ReturnType<typeof rule>[]) =>
            defineMonitoring(
                config({
                    defaults: {
                        rules,
                        resolveAfter: 3,
                        remindEvery: null,
                        timeout: '1s',
                    },
                }),
            )
        const before = withRules([
            rule('down', consecutiveFailures(1), 'warning', { notify: false }),
        ])
        await runChecks(before, '1m', { ...base, now: () => START })
        const after = withRules([
            rule('slow', consecutiveFailures(10), 'warning'),
        ])
        await runChecks(after, '1m', { ...base, now: () => START + 1 })
        expect(db.query('SELECT rule_id, status FROM incidents')).toEqual([
            { rule_id: 'down', status: 'resolved' },
        ])
        expect(sent).toEqual([])
    })

    it('records changes in the failure while an incident is open', async () => {
        for (let i = 0; i < 3; i++) await h.tick(fail)
        await h.tick({ status: 'fail', message: 'Request failed: timed out' })
        expect(
            h.db.query(
                "SELECT message FROM incident_events WHERE type = 'changed'",
            ),
        ).toEqual([{ message: 'Request failed: timed out' }])
    })

    it('turns crashing and hanging checks into failures', async () => {
        const crashed = await h.tick(() => Promise.reject(new Error('boom')))
        expect(crashed.failed).toBe(1)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        try {
            const hanging = h.tick(() => new Promise<CheckOutcome>(() => {}))
            await vi.advanceTimersByTimeAsync(1_000)
            await hanging
        } finally {
            vi.useRealTimers()
        }
        expect(
            h.db.query('SELECT message FROM check_results ORDER BY id'),
        ).toEqual([
            { message: 'Check error: boom' },
            { message: 'Timed out after 1 s' },
        ])
    })

    it('only runs checks on the schedule that fired', async () => {
        const monitoring = defineMonitoring(config())
        const run = vi.fn(async () => pass)
        const summary = await runChecks(monitoring, '5m', {
            store: new D1Store(createTestD1()),
            env: {} as Env,
            notifier: { send: async () => {} },
            kinds: { reachability: { run } },
        })
        expect(summary.checks).toBe(0)
        expect(run).not.toHaveBeenCalled()
    })

    it('evaluates conditions over recent history', async () => {
        const custom = harness(
            config({
                defaults: {
                    rules: [
                        rule(
                            'flaky',
                            failureRate({
                                within: '10m',
                                above: 0.5,
                                minRuns: 4,
                            }),
                            'warning',
                        ),
                    ],
                    resolveAfter: 1,
                    remindEvery: null,
                    timeout: '1s',
                },
            }),
        )
        for (const outcome of [fail, pass, fail]) await custom.tick(outcome)
        expect(custom.sent).toEqual([])
        await custom.tick(fail) // 3 of 4 runs failed
        expect(custom.sent.map(n => [n.type, n.incident.severity])).toEqual([
            ['opened', 'warning'],
        ])
    })

    it('resolves an open incident whose rule was removed from the configuration', async () => {
        const db = createTestD1()
        const store = new D1Store(db)
        const base = {
            store,
            env: {} as Env,
            notifier: { send: async () => {} },
        }
        const failing = { reachability: { run: async () => fail } }
        const before = defineMonitoring(config())
        for (let i = 0; i < 3; i++)
            await runChecks(before, '1m', {
                ...base,
                kinds: failing,
                now: () => START + i,
            })

        const after = defineMonitoring(
            config({
                defaults: {
                    rules: [rule('slow', consecutiveFailures(10), 'warning')],
                    resolveAfter: 3,
                    remindEvery: null,
                    timeout: '1s',
                },
            }),
        )
        await runChecks(after, '1m', {
            ...base,
            kinds: failing,
            now: () => START + 10,
        })
        expect(db.query('SELECT rule_id, status FROM incidents')).toEqual([
            { rule_id: 'down', status: 'resolved' },
        ])
    })
})

describe('overview', () => {
    it('includes the components of each check', async () => {
        const h = harness()
        const monitoring = defineMonitoring(config())
        await h.tick({
            ...pass,
            components: [
                { name: 'payments-db', status: 'pass', latencyMs: 12 },
                {
                    name: 'rate-limit-kv',
                    status: 'fail',
                    message: 'KV unavailable',
                },
            ],
        })
        const overview = await buildOverview(monitoring, new D1Store(h.db))
        expect(overview.services[0]?.checks[0]?.components).toEqual([
            { name: 'payments-db', status: 'pass', latencyMs: 12 },
            {
                name: 'rate-limit-kv',
                status: 'fail',
                message: 'KV unavailable',
            },
        ])
    })

    it('ignores checks that have not run yet, unless nothing has', async () => {
        const daily = (id: string) =>
            reachability(id, {
                url: 'https://example.com/',
                expectStatus: 200,
                every: '1d',
            })
        const withDaily = config({
            services: [
                service('payments', {
                    name: 'Payments',
                    checks: [
                        reachability('reachability', {
                            url: 'https://billing.example.com/',
                            expectStatus: 404,
                            every: '1m',
                        }),
                        daily('nightly'),
                    ],
                }),
                service('maintenance', {
                    name: 'Maintenance',
                    checks: [daily('job')],
                }),
            ],
        })
        const h = harness(withDaily)
        const monitoring = defineMonitoring(withDaily)
        const store = new D1Store(h.db)
        expect((await buildOverview(monitoring, store)).status).toBe('unknown')

        // Only the every-minute check runs; the daily ones haven't yet.
        await h.tick(pass)
        const overview = await buildOverview(monitoring, store)
        expect(overview.status).toBe('up')
        expect(overview.services.map(s => [s.id, s.status])).toEqual([
            ['payments', 'up'],
            ['maintenance', 'unknown'],
        ])
    })

    it('counts quiet incidents on several checks as degraded, not an outage', async () => {
        const twoChecks = (notify: boolean) =>
            config({
                defaults: {
                    rules: [
                        rule('down', consecutiveFailures(1), 'warning', {
                            notify,
                        }),
                    ],
                    resolveAfter: 3,
                    remindEvery: null,
                    timeout: '1s',
                },
                services: [
                    service('payments', {
                        name: 'Payments',
                        checks: ['one', 'two'].map(id =>
                            reachability(id, {
                                url: `https://${id}.example.com/`,
                                expectStatus: 404,
                                every: '1m',
                            }),
                        ),
                    }),
                ],
            })
        for (const [notify, status] of [
            [false, 'degraded'],
            [true, 'down'],
        ] as const) {
            const h = harness(twoChecks(notify))
            await h.tick(fail)
            const overview = await buildOverview(
                defineMonitoring(twoChecks(notify)),
                new D1Store(h.db),
            )
            expect(overview.services[0]?.incidents).toHaveLength(2)
            expect(overview.services[0]?.status).toBe(status)
        }
    })

    it('reports services as down while a critical incident is open', async () => {
        const h = harness()
        const monitoring = defineMonitoring(config())
        const store = new D1Store(h.db)

        expect((await buildOverview(monitoring, store)).status).toBe('unknown')

        await h.tick(pass)
        expect(
            (await buildOverview(monitoring, store)).services[0],
        ).toMatchObject({
            status: 'up',
            checks: [
                {
                    id: 'reachability',
                    status: 'up',
                    message: 'HTTP 404',
                    latencyMs: 40,
                },
            ],
        })

        // One failure isn't confirmed yet: the rule needs three in a row.
        await h.tick(fail)
        const first = await buildOverview(monitoring, store)
        expect(first.status).toBe('unconfirmed')
        expect(first.services[0]?.checks[0]).toMatchObject({
            status: 'down',
            incident: null,
        })

        await h.tick(fail)
        await h.tick(fail)
        const overview = await buildOverview(monitoring, store)
        expect(overview.status).toBe('down')
        expect(overview.services[0]?.checks[0]?.incident).toBe('critical')
        expect(overview.services[0]?.incidents).toMatchObject([
            {
                checkName: 'Public endpoint',
                severity: 'critical',
                lastMessage: fail.message,
            },
        ])
    })
})

describe('incident numbers', () => {
    it('numbers several incidents opened in one save, and saves the rest of the run', async () => {
        const db = createTestD1()
        const store = new D1Store(db)
        const incident = (id: string, checkKey: string) => ({
            id,
            checkKey,
            serviceId: checkKey.split('/')[0] ?? '',
            ruleId: 'down',
            severity: 'critical' as const,
            status: 'open' as const,
            openedAt: START,
            resolvedAt: null,
            lastFailureAt: START,
            lastMessage: 'down',
            clearStreak: 0,
            lastNotifiedAt: null,
            pendingNotification: 'opened' as const,
            resolvedBy: null,
            resolution: null,
            held: false,
        })
        await store.save({
            ...emptyChanges(),
            results: [
                {
                    checkKey: 'a/health',
                    ranAt: START,
                    status: 'fail',
                    latencyMs: null,
                    message: 'down',
                    metrics: null,
                },
            ],
            incidents: [
                incident('first', 'a/health'),
                incident('second', 'b/health'),
                incident('third', 'c/health'),
            ],
        })
        // Saving an incident again keeps its number.
        await store.save({
            ...emptyChanges(),
            incidents: [{ ...incident('second', 'b/health'), number: 2 }],
        })
        expect(
            await store.getIncidentNumbers(['first', 'second', 'third']),
        ).toEqual(
            new Map([
                ['first', 1],
                ['second', 2],
                ['third', 3],
            ]),
        )
        expect(db.query('SELECT check_key FROM check_results')).toEqual([
            { check_key: 'a/health' },
        ])
    })
})

describe('incidents resolved by hand', () => {
    beforeEach(() => {
        vi.spyOn(console, 'error').mockImplementation(() => {})
    })

    const monitoring = defineMonitoring(config())
    const silent = { send: () => Promise.resolve() }
    const resolveByHand = (h: Harness, ref = '1') =>
        resolveIncident(
            monitoring,
            h.db as unknown as D1Database,
            silent,
            ref,
            {
                by: 'ada@example.com',
                reason: 'Not a real problem',
                at: h.now(),
            },
        )

    it('doesn’t reopen while the rule still fires, and opens a new incident once it cleared and came back', async () => {
        const h = harness()
        for (let i = 0; i < 3; i++) await h.tick(fail)
        expect(await resolveByHand(h)).toEqual({
            status: 'resolved',
            notified: true,
        })

        // Still failing: held, so nothing opens and nothing is sent.
        for (let i = 0; i < 5; i++) {
            const run = await h.tick(fail)
            expect(run).toMatchObject({ opened: 0, notified: 0 })
        }
        expect(
            h.db.query('SELECT number, status, held FROM incidents'),
        ).toEqual([{ number: 1, status: 'resolved', held: 1 }])

        // A pass, then a failure: the hold's clear count starts over.
        await h.tick(pass)
        await h.tick(fail)
        expect(h.db.query('SELECT held, clear_streak FROM incidents')).toEqual([
            { held: 1, clear_streak: 0 },
        ])

        // Cleared for `resolveAfter` (3) runs: the hold ends, without an email.
        for (let i = 0; i < 3; i++) await h.tick(pass)
        expect(h.db.query('SELECT held FROM incidents')).toEqual([{ held: 0 }])
        expect(
            h.db.query(
                "SELECT message FROM incident_events WHERE type = 'changed' ORDER BY id DESC LIMIT 1",
            ),
        ).toEqual([
            {
                message:
                    'The condition has cleared; if it comes back, a new incident opens',
            },
        ])
        expect(h.sent.map(n => n.type)).toEqual(['opened'])

        // It comes back: a new incident.
        for (let i = 0; i < 3; i++) await h.tick(fail)
        expect(
            h.db.query('SELECT number, status FROM incidents ORDER BY number'),
        ).toEqual([
            { number: 1, status: 'resolved' },
            { number: 2, status: 'open' },
        ])
        expect(h.sent.map(n => n.type)).toEqual(['opened', 'opened'])
    })

    it('doesn’t undo a resolve that happens while a run is in progress', async () => {
        const h = harness()
        for (let i = 0; i < 3; i++) await h.tick(fail)
        // The run loads the open incident, then someone resolves it before the run saves.
        const run = h.tick(async () => {
            await resolveByHand(h)
            return { ...fail, message: 'Expected HTTP 404, got 503' }
        })
        await run
        expect(
            h.db.query(
                'SELECT status, resolved_by, held, last_message FROM incidents',
            ),
        ).toEqual([
            {
                status: 'resolved',
                resolved_by: 'ada@example.com',
                held: 1,
                last_message: 'Expected HTTP 404, got 502',
            },
        ])
        // And no second incident opened next to it.
        await h.tick(fail)
        expect(h.db.query('SELECT COUNT(*) AS n FROM incidents')).toEqual([
            { n: 1 },
        ])
    })

    it('ends the hold when its rule is removed from the configuration', async () => {
        const h = harness()
        for (let i = 0; i < 3; i++) await h.tick(fail)
        await resolveByHand(h)
        // Same database, a configuration without the `down` rule.
        const withoutRule = config({
            defaults: {
                ...config().defaults,
                rules: [rule('slow', consecutiveFailures(10), 'warning')],
            },
        })
        await runChecks(defineMonitoring(withoutRule), '1m', {
            store: new D1Store(h.db),
            env: {} as Env,
            now: () => h.now() + MINUTE,
            kinds: { reachability: { run: () => Promise.resolve(fail) } },
            notifier: silent,
        })
        expect(h.db.query('SELECT held FROM incidents')).toEqual([{ held: 0 }])
    })
})
