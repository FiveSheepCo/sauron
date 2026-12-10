import { describe, expect, it } from 'vitest'
import { buildHistory } from '../src/worker/history.ts'
import { getIncident, listIncidents } from '../src/worker/incidents.ts'
import { maintainHistory } from '../src/worker/monitoring/rollups.ts'
import { monitoring } from './fixtures/monitoring.ts'
import { createTestD1, type TestD1 } from './helpers/d1.ts'

const HOUR = 3_600_000
const DAY = 86_400_000
const NOW = Date.UTC(2026, 10, 11, 12, 30)
const CHECK = 'billing/reachability'

function result(db: TestD1, checkKey: string, ranAt: number, status: string) {
    db.query(
        "INSERT INTO check_results (check_key, ran_at, status, message) VALUES (?, ?, ?, 'x')",
        checkKey,
        ranAt,
        status,
    )
}

describe('history', () => {
    it('counts runs and failures per hour over the last 24 hours', async () => {
        const db = createTestD1()
        result(db, CHECK, NOW - 10 * 60_000, 'pass')
        result(db, CHECK, NOW - 5 * 60_000, 'fail')
        result(db, CHECK, NOW - 3 * HOUR, 'pass')
        // Too old for the range, and a check that isn't configured anymore.
        result(db, CHECK, NOW - 25 * HOUR, 'fail')
        result(db, 'gone/check', NOW - 60_000, 'fail')

        const history = await buildHistory(monitoring, db, '24h', NOW)
        const currentHour = Date.UTC(2026, 10, 11, 12)
        expect(history).toMatchObject({
            range: '24h',
            from: currentHour - 23 * HOUR,
            bucketMs: HOUR,
            buckets: 24,
        })
        expect(history.checks).toEqual({
            [CHECK]: [
                {
                    start: currentHour - 3 * HOUR,
                    runs: 1,
                    failures: 0,
                    lastAt: NOW - 3 * HOUR,
                    lastFailed: false,
                },
                {
                    start: currentHour,
                    runs: 2,
                    failures: 1,
                    lastAt: NOW - 5 * 60_000,
                    lastFailed: true,
                },
            ],
        })
        expect(history.everyMs[CHECK]).toBe(60_000)
    })

    it('finds the run before the range for checks that run less often than a bucket', async () => {
        const db = createTestD1()
        const daily = 'app-store/sales-reports'
        // Yesterday's daily run, and an older one that doesn't matter.
        result(db, daily, NOW - 20 * HOUR - 26 * HOUR, 'pass')
        result(db, daily, NOW - 25 * HOUR, 'fail')
        // Every-minute checks have a run in every hourly bucket, so none is looked up.
        result(db, CHECK, NOW - 25 * HOUR, 'pass')

        const history = await buildHistory(monitoring, db, '24h', NOW)
        expect(history.everyMs[daily]).toBe(24 * HOUR)
        expect(history.previous).toEqual({
            [daily]: { at: NOW - 25 * HOUR, failed: true },
        })
        // Days are long enough for every check.
        expect(
            (await buildHistory(monitoring, db, '30d', NOW)).previous,
        ).toEqual({})
    })

    it('reads daily rollups for rolled-up days and raw results for the rest', async () => {
        const db = createTestD1()
        const today = Date.UTC(2026, 10, 11)
        for (const offset of [2, 1]) {
            result(db, CHECK, today - offset * DAY + HOUR, 'pass')
            result(db, CHECK, today - offset * DAY + 2 * HOUR, 'fail')
        }
        // Roll up as the nightly job would have yesterday: two days ago only.
        await maintainHistory(db, {
            now: today - DAY + 15 * 60_000,
            keepRawDays: 14,
            keepHourlyDays: 365,
        })
        // The raw results of a rolled-up day aren't counted twice.
        result(db, CHECK, NOW - HOUR, 'pass')

        const history = await buildHistory(monitoring, db, '30d', NOW)
        expect(history.from).toBe(today - 29 * DAY)
        expect(history.checks[CHECK]).toEqual([
            { start: today - 2 * DAY, runs: 2, failures: 1 },
            {
                start: today - DAY,
                runs: 2,
                failures: 1,
                lastAt: today - DAY + 2 * HOUR,
                lastFailed: true,
            },
            {
                start: today,
                runs: 1,
                failures: 0,
                lastAt: NOW - HOUR,
                lastFailed: false,
            },
        ])
    })
})

describe('incidents', () => {
    function seed() {
        const db = createTestD1()
        const incident = (
            id: string,
            openedAt: number,
            status: string,
            checkKey = CHECK,
        ) =>
            db.query(
                `INSERT INTO incidents (id, check_key, service_id, rule_id, severity, status, opened_at, resolved_at, last_failure_at, last_message, last_notified_at)
                 VALUES (?, ?, ?, 'down', 'critical', ?, ?, ?, ?, 'Expected HTTP 404, got 502', ?)`,
                id,
                checkKey,
                checkKey.split('/')[0] ?? '',
                status,
                openedAt,
                status === 'resolved' ? openedAt + HOUR : null,
                openedAt,
                openedAt + 60_000,
            )
        incident('a', NOW - 3 * DAY, 'resolved')
        incident('b', NOW - 2 * DAY, 'resolved', 'removed-service/check')
        incident('c', NOW - DAY, 'open')
        db.query(
            `INSERT INTO incident_events (incident_id, at, type, message, data) VALUES
             ('a', ?, 'opened', 'Public endpoint failed 3 times in a row: Expected HTTP 404, got 502', ?),
             ('a', ?, 'notified', 'Sent the opened notification', NULL),
             ('a', ?, 'notify_failed', 'Sending failed', '{"error":"Email Sending unavailable"}'),
             ('a', ?, 'resolved', 'Recovered: HTTP 404', '{"outcome":{"status":"pass","message":"HTTP 404","metrics":{"latencyMs":40}}}')`,
            NOW - 3 * DAY,
            JSON.stringify({
                outcome: {
                    status: 'fail',
                    message: 'Expected HTTP 404, got 502',
                    metrics: { latencyMs: 120 },
                    components: [
                        {
                            name: 'payments-db',
                            status: 'fail',
                            message: 'down',
                            latencyMs: 3,
                        },
                    ],
                },
            }),
            NOW - 3 * DAY + 60_000,
            NOW - 3 * DAY + 90_000,
            NOW - 3 * DAY + HOUR,
        )
        return db
    }

    it('lists incidents newest first, a page at a time', async () => {
        const db = seed()
        const first = await listIncidents(monitoring, db, { limit: 2 })
        expect(first.incidents.map(i => [i.id, i.status])).toEqual([
            ['c', 'open'],
            ['b', 'resolved'],
        ])
        expect(first.incidents[0]).toMatchObject({
            serviceName: 'Billing',
            checkName: 'Public endpoint',
            ruleTitle: null,
            notified: true,
        })
        // An incident of a check that was removed keeps its stored IDs as names.
        expect(first.incidents[1]).toMatchObject({
            serviceName: 'removed-service',
            checkName: 'removed-service/check',
        })
        const second = await listIncidents(monitoring, db, {
            limit: 2,
            before: first.next ?? 0,
        })
        expect(second).toMatchObject({
            incidents: [{ id: 'a' }],
            next: null,
        })
    })

    it('shows one incident with its timeline and evidence', async () => {
        const db = seed()
        const incident = await getIncident(monitoring, db, 'a')
        expect(incident).toMatchObject({
            id: 'a',
            status: 'resolved',
            rule: 'failed 3 times in a row',
        })
        expect(incident?.events).toEqual([
            {
                at: NOW - 3 * DAY,
                type: 'opened',
                message:
                    'Public endpoint failed 3 times in a row: Expected HTTP 404, got 502',
                evidence: {
                    metrics: { latencyMs: 120 },
                    components: [
                        {
                            name: 'payments-db',
                            status: 'fail',
                            message: 'down',
                        },
                    ],
                },
            },
            {
                at: NOW - 3 * DAY + 60_000,
                type: 'notified',
                message: 'Sent the opened notification',
                evidence: null,
            },
            {
                at: NOW - 3 * DAY + 90_000,
                type: 'notify_failed',
                message: 'Sending failed',
                evidence: { error: 'Email Sending unavailable' },
            },
            {
                at: NOW - 3 * DAY + HOUR,
                type: 'resolved',
                message: 'Recovered: HTTP 404',
                evidence: { metrics: { latencyMs: 40 } },
            },
        ])
        expect(await getIncident(monitoring, db, 'missing')).toBeNull()
    })
})
