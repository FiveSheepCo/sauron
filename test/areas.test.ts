import { describe, expect, it } from 'vitest'
import { listIncidents } from '../src/worker/incidents.ts'
import { defineMonitoring } from '../src/worker/monitoring/config.ts'
import { D1Store } from '../src/worker/monitoring/store.ts'
import { buildOverview } from '../src/worker/overview.ts'
import { monitoring } from './fixtures/monitoring.ts'
import { createTestD1, type TestD1 } from './helpers/d1.ts'

const NOW = Date.UTC(2026, 10, 11, 12)

function state(
    db: TestD1,
    checkKey: string,
    status: 'pass' | 'fail',
    metrics?: Record<string, number>,
) {
    db.query(
        `INSERT INTO check_state (check_key, status, status_since, last_ran_at, last_message, last_latency_ms, last_metrics, consecutive_failures, consecutive_passes)
         VALUES (?, ?, ?, ?, 'x', NULL, ?, ?, ?)`,
        checkKey,
        status,
        NOW - 60_000,
        NOW - 60_000,
        metrics ? JSON.stringify(metrics) : null,
        status === 'fail' ? 1 : 0,
        status === 'pass' ? 1 : 0,
    )
}

function incident(
    db: TestD1,
    id: string,
    checkKey: string,
    severity: 'warning' | 'critical' | 'notice',
    openedAt = NOW - 3_600_000,
) {
    db.query(
        `INSERT INTO incidents (id, check_key, service_id, rule_id, severity, status, opened_at, last_failure_at, last_message)
         VALUES (?, ?, ?, 'r', ?, 'open', ?, ?, 'x')`,
        id,
        checkKey,
        checkKey.split('/')[0] ?? '',
        severity,
        openedAt,
        openedAt,
    )
}

describe('areas', () => {
    it('puts every check in at least one area', () => {
        for (const check of monitoring.checks) {
            expect(check.areas.length).toBeGreaterThan(0)
        }
    })

    it('rejects unknown or empty areas', () => {
        const base = {
            dashboardUrl: 'https://example.test',
            defaults: {
                rules: monitoring.config.defaults.rules,
                resolveAfter: 3,
                remindEvery: '24h' as const,
                timeout: '10s' as const,
            },
            notify: monitoring.config.notify,
        }
        const check = monitoring.config.services[0]?.checks[0]
        if (!check) throw new Error('no check')
        expect(() =>
            defineMonitoring({
                ...base,
                services: [
                    {
                        id: 'a',
                        name: 'A',
                        area: 'elsewhere',
                        checks: [{ ...check, areas: [] }],
                    },
                ],
            }),
        ).toThrow(/unknown area "elsewhere"[\s\S]*areas can't be empty/)
    })

    it('rejects invalid, duplicate, and reserved area IDs', () => {
        const check = monitoring.config.services[0]?.checks[0]
        if (!check) throw new Error('no check')
        expect(() =>
            defineMonitoring({
                ...monitoring.config,
                areas: [
                    { id: 'Bad ID', name: 'Bad' },
                    { id: 'all', name: 'All' },
                    { id: 'one', name: 'One' },
                    { id: 'one', name: 'One again' },
                ],
                services: [{ id: 'a', name: 'A', checks: [check] }],
            }),
        ).toThrow(
            /areas\.Bad ID: invalid ID[\s\S]*"all" is a reserved path[\s\S]*duplicate area ID/,
        )
    })

    it('puts services without an area in the first one, or "services" by default', () => {
        const check = monitoring.config.services[0]?.checks[0]
        if (!check) throw new Error('no check')
        const services = [{ id: 'a', name: 'A', checks: [check] }]
        const custom = defineMonitoring({
            ...monitoring.config,
            areas: [
                { id: 'backend', name: 'Backend' },
                { id: 'sites', name: 'Sites', counts: 'checks' },
            ],
            services,
        })
        expect(custom.areas.map(area => area.id)).toEqual(['backend', 'sites'])
        expect(custom.checks[0]?.areas).toEqual(['backend'])

        const { areas: _, ...withoutAreas } = monitoring.config
        const fallback = defineMonitoring({ ...withoutAreas, services })
        expect(fallback.areas).toEqual([{ id: 'services', name: 'Services' }])
        expect(fallback.checks[0]?.areas).toEqual(['services'])
    })

    it('gives each area the status of only its own checks', async () => {
        const db = createTestD1()
        for (const check of monitoring.checks) state(db, check.key, 'pass')
        db.query(
            "UPDATE check_state SET status = 'fail', last_metrics = ? WHERE check_key = 'chat/ai-spend'",
            JSON.stringify({ spendToProceeds: 0.62 }),
        )
        incident(db, 'spend', 'chat/ai-spend', 'warning')

        const overview = await buildOverview(monitoring, new D1Store(db), NOW)
        const status = Object.fromEntries(
            overview.areas.map(area => [area.id, area.status]),
        )
        expect(
            overview.areas.map(({ id, name, counts }) => ({
                id,
                name,
                counts,
            })),
        ).toEqual([
            { id: 'services', name: 'Services', counts: 'services' },
            { id: 'ai', name: 'AI', counts: 'services' },
            { id: 'websites', name: 'Websites', counts: 'checks' },
            { id: 'providers', name: 'Providers', counts: 'services' },
        ])
        // The spend check lives in AI only, so the gateway is healthy as a service.
        expect(status).toEqual({
            services: 'up',
            ai: 'degraded',
            websites: 'up',
            providers: 'up',
        })
        expect(overview.status).toBe('degraded')

        const ai = overview.areas.find(area => area.id === 'ai')
        expect(ai?.services).toEqual([
            {
                id: 'chat',
                status: 'degraded',
                checkIds: ['ai-gateway', 'ai-spend'],
            },
            {
                id: 'assistant',
                status: 'up',
                checkIds: ['ai-gateway', 'models', 'ai-spend'],
            },
            { id: 'openrouter', status: 'up', checkIds: ['credits'] },
        ])
        const spend = overview.services
            .find(service => service.id === 'chat')
            ?.checks.find(check => check.id === 'ai-spend')
        expect(spend?.metrics).toEqual({ spendToProceeds: 0.62 })
    })

    it('keeps notices out of every status and lists them with their check', async () => {
        const db = createTestD1()
        for (const check of monitoring.checks) state(db, check.key, 'pass')
        db.query(
            `INSERT INTO incidents (id, check_key, service_id, rule_id, severity, status, opened_at, last_failure_at, last_message)
             VALUES ('spend', 'chat/ai-spend', 'chat', 'spend-over-half-of-proceeds', 'notice', 'open', ?, ?, '62% of proceeds')`,
            NOW - 3_600_000,
            NOW - 3_600_000,
        )

        const overview = await buildOverview(monitoring, new D1Store(db), NOW)
        expect(overview.status).toBe('up')
        expect(overview.areas.every(area => area.status === 'up')).toBe(true)
        const gateway = overview.services.find(service => service.id === 'chat')
        expect(gateway?.status).toBe('up')
        expect(gateway?.incidents).toEqual([])
        const spend = gateway?.checks.find(check => check.id === 'ai-spend')
        expect(spend?.incident).toBeNull()
        expect(spend?.notices).toEqual([
            {
                id: 'spend',
                number: null,
                title: 'AI spend is over half of App Store proceeds (30 days)',
                openedAt: NOW - 3_600_000,
                lastMessage: '62% of proceeds',
            },
        ])

        // It's still in the incident history.
        const page = await listIncidents(monitoring, db, {})
        expect(page.incidents.map(i => [i.id, i.severity])).toEqual([
            ['spend', 'notice'],
        ])
    })

    it('confirms problems before calling them degraded or an outage', async () => {
        const db = createTestD1()
        for (const check of monitoring.checks) state(db, check.key, 'pass')
        const status = async () => {
            const overview = await buildOverview(
                monitoring,
                new D1Store(db),
                NOW,
            )
            return overview.services.find(s => s.id === 'billing')?.status
        }
        // A failure without an incident is only a possible issue.
        db.query(
            "UPDATE check_state SET status = 'fail' WHERE check_key = 'billing/worker-errors'",
        )
        expect(await status()).toBe('unconfirmed')
        // A warning incident confirms it.
        incident(db, 'errors', 'billing/worker-errors', 'warning')
        expect(await status()).toBe('degraded')
        // Incidents on two checks are an outage, even as warnings.
        incident(db, 'notifications', 'billing/notification-errors', 'warning')
        expect(await status()).toBe('down')
    })

    it('lists the incidents of one area', async () => {
        const db = createTestD1()
        incident(db, 'spend', 'chat/ai-spend', 'warning', NOW - 3)
        incident(db, 'gateway', 'chat/ai-gateway', 'warning', NOW - 2)
        incident(db, 'blog', 'websites/blog', 'critical', NOW - 1)

        const ids = async (area?: string) =>
            (
                await listIncidents(monitoring, db, area ? { area } : {})
            ).incidents.map(i => i.id)
        expect(await ids()).toEqual(['blog', 'gateway', 'spend'])
        expect(await ids('ai')).toEqual(['gateway', 'spend'])
        expect(await ids('services')).toEqual(['gateway'])
        expect(await ids('websites')).toEqual(['blog'])
        expect(await ids('providers')).toEqual([])
    })
})
