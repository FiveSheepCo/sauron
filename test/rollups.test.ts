import { describe, expect, it } from 'vitest'
import { historyKind } from '../src/worker/monitoring/checks/rollups.ts'
import { maintainHistory, summarize } from '../src/worker/monitoring/rollups.ts'
import { createTestD1, type TestD1 } from './helpers/d1.ts'

const HOUR = 3_600_000
const DAY = 86_400_000
const NOW = Date.UTC(2026, 10, 11, 0, 15)
const day = (date: string) => Date.parse(`${date}T00:00:00Z`)

function result(
    db: TestD1,
    checkKey: string,
    ranAt: number,
    status: 'pass' | 'fail',
    latencyMs: number | null = null,
    metrics: Record<string, number> | null = null,
) {
    db.query(
        'INSERT INTO check_results (check_key, ran_at, status, latency_ms, message, metrics) VALUES (?, ?, ?, ?, ?, ?)',
        checkKey,
        ranAt,
        status,
        latencyMs,
        status === 'pass' ? 'ok' : 'nope',
        metrics ? JSON.stringify(metrics) : null,
    )
}

const row = (
    ranAt: number,
    status: 'pass' | 'fail',
    latency: number | null,
    metrics?: Record<string, number>,
) => ({
    check_key: 'a/b',
    ran_at: ranAt,
    status,
    latency_ms: latency,
    metrics: metrics ? JSON.stringify(metrics) : null,
})

describe('summarize', () => {
    it('counts runs and summarizes latency and metrics', () => {
        const rows = [
            row(1, 'pass', 100, { errors: 0 }),
            row(2, 'fail', null, { errors: 4 }),
            row(3, 'pass', 300, { errors: 2, requests: 10 }),
            row(4, 'pass', 200),
        ]
        expect(summarize('a/b', 'hour', 0, rows)).toEqual({
            checkKey: 'a/b',
            granularity: 'hour',
            bucket: 0,
            runs: 4,
            passes: 3,
            failures: 1,
            latencyMin: 100,
            latencyAvg: 200,
            latencyMax: 300,
            latencyP95: 300,
            metrics: {
                errors: { min: 0, avg: 2, max: 4, last: 2 },
                requests: { min: 10, avg: 10, max: 10, last: 10 },
            },
        })
    })

    it('uses the nearest rank for the 95th percentile', () => {
        const rows = Array.from({ length: 20 }, (_, i) =>
            row(i, 'pass', (i + 1) * 10),
        )
        expect(summarize('a/b', 'day', 0, rows).latencyP95).toBe(190)
    })
})

describe('history maintenance', () => {
    function seed() {
        const db = createTestD1()
        for (const date of ['2026-11-08', '2026-11-09', '2026-11-10']) {
            // Two runs in the first hour, one in the second; one check fails once.
            result(db, 'svc/up', day(date) + 60_000, 'pass', 100)
            result(db, 'svc/up', day(date) + 120_000, 'fail', 300)
            result(db, 'svc/up', day(date) + HOUR + 60_000, 'pass', 200)
            result(db, 'svc/errors', day(date) + 60_000, 'pass', null, {
                errors: 1,
            })
        }
        // Today's results aren't complete yet, so they aren't rolled up.
        result(db, 'svc/up', NOW - 60_000, 'pass', 100)
        return db
    }
    const options = { now: NOW, keepRawDays: 2, keepHourlyDays: 365 }

    it('rolls up every complete day, then prunes raw results past retention', async () => {
        const db = seed()
        expect(await maintainHistory(db, options)).toEqual({
            rolledUp: ['2026-11-08', '2026-11-09', '2026-11-10'],
            rolledUpResults: 12,
            deletedResults: 4,
            deletedHourly: 0,
        })

        expect(
            db.query(
                "SELECT check_key, bucket, runs, passes, failures, latency_avg, latency_p95, metrics FROM check_rollups WHERE granularity = 'day' AND bucket = ? ORDER BY check_key",
                day('2026-11-10'),
            ),
        ).toEqual([
            {
                check_key: 'svc/errors',
                bucket: day('2026-11-10'),
                runs: 1,
                passes: 1,
                failures: 0,
                latency_avg: null,
                latency_p95: null,
                metrics: JSON.stringify({
                    errors: { min: 1, avg: 1, max: 1, last: 1 },
                }),
            },
            {
                check_key: 'svc/up',
                bucket: day('2026-11-10'),
                runs: 3,
                passes: 2,
                failures: 1,
                latency_avg: 200,
                latency_p95: 300,
                metrics: null,
            },
        ])
        expect(
            db.query(
                "SELECT bucket, runs FROM check_rollups WHERE granularity = 'hour' AND check_key = 'svc/up' AND bucket >= ? ORDER BY bucket",
                day('2026-11-10'),
            ),
        ).toEqual([
            { bucket: day('2026-11-10'), runs: 2 },
            { bucket: day('2026-11-10') + HOUR, runs: 1 },
        ])
        // Raw results older than two days are gone; the newer ones and today's stay.
        expect(
            db.query<{ ran_at: number }>(
                'SELECT MIN(ran_at) AS ran_at FROM check_results',
            )[0]?.ran_at,
        ).toBeGreaterThanOrEqual(day('2026-11-09'))
        expect(db.query('SELECT COUNT(*) AS n FROM check_results')).toEqual([
            { n: 9 },
        ])
    })

    it('does nothing more on a rerun, and rolls up a day again only when asked to', async () => {
        const db = seed()
        await maintainHistory(db, options)
        expect(await maintainHistory(db, options)).toEqual({
            rolledUp: [],
            rolledUpResults: 0,
            deletedResults: 0,
            deletedHourly: 0,
        })
        // A missed day is caught up the next time, with the newer days left alone.
        db.query("DELETE FROM rollup_days WHERE date = '2026-11-10'")
        db.query(
            'DELETE FROM check_rollups WHERE bucket >= ?',
            day('2026-11-10'),
        )
        expect(
            (await maintainHistory(db, { ...options, now: NOW + DAY }))
                .rolledUp,
        ).toEqual(['2026-11-10', '2026-11-11'])
        expect(
            db.query(
                "SELECT COUNT(*) AS n FROM check_rollups WHERE granularity = 'day'",
            ),
        ).toEqual([{ n: 7 }])
    })

    it('prunes hourly rollups past retention and keeps daily ones', async () => {
        const db = createTestD1()
        const old = day('2025-11-01')
        db.query(
            "INSERT INTO check_rollups (check_key, granularity, bucket, runs, passes, failures) VALUES ('svc/up', 'hour', ?, 1, 1, 0), ('svc/up', 'day', ?, 1, 1, 0)",
            old,
            old,
        )
        expect((await maintainHistory(db, options)).deletedHourly).toBe(1)
        expect(db.query('SELECT granularity FROM check_rollups')).toEqual([
            { granularity: 'day' },
        ])
    })

    it('deletes large backlogs in chunks', async () => {
        const db = createTestD1()
        const start = day('2026-10-01')
        db.query(
            `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 12000)
             INSERT INTO check_results (check_key, ran_at, status, message)
             SELECT 'svc/up', ? + i * 60000, 'pass', 'ok' FROM n`,
            start,
        )
        const result = await maintainHistory(db, options)
        expect(result.deletedResults).toBe(12001)
        // Every result was rolled up before any was deleted.
        expect(result.rolledUpResults).toBe(12001)
        expect(db.query('SELECT COUNT(*) AS n FROM check_results')).toEqual([
            { n: 0 },
        ])
    })

    it('reports what it did as a check', async () => {
        const db = seed()
        expect(
            await historyKind.run(
                { keepRawDays: 2, keepHourlyDays: 365 },
                {
                    env: { DB: db } as unknown as Env,
                    signal: new AbortController().signal,
                    now: NOW,
                },
            ),
        ).toMatchObject({
            status: 'pass',
            message:
                'Rolled up 3 days (12 results); deleted 4 results older than 2 days',
        })
    })
})
