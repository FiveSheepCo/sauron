import type { Monitoring } from './monitoring/config.ts'
import { durationMs } from './monitoring/duration.ts'
import { utcDate } from './monitoring/rollups.ts'

const HOUR = 3_600_000
const DAY = 86_400_000

export const HISTORY_RANGES = ['24h', '30d', '90d'] as const
export type HistoryRange = (typeof HISTORY_RANGES)[number]

export function isHistoryRange(value: unknown): value is HistoryRange {
    return HISTORY_RANGES.includes(value as HistoryRange)
}

/**
 * Runs and failures of one check in one bucket (an hour or a UTC day). Buckets read from raw
 * results also say when the last run was and whether it failed.
 */
export type HistoryBucket = {
    start: number
    runs: number
    failures: number
    lastAt?: number
    lastFailed?: boolean
}

/** A check's latest run before the range, for checks that run less often than once a bucket. */
export type PreviousRun = { at: number; failed: boolean }

export type History = {
    range: HistoryRange
    /** Start of the first bucket; buckets follow each other without gaps. */
    from: number
    bucketMs: number
    buckets: number
    /** Buckets with at least one run, per check key, oldest first. */
    checks: Record<string, HistoryBucket[]>
    /**
     * How often each check runs. A bucket without runs that falls within that interval of the
     * last run had no run due, which the dashboard shows differently from missing data.
     */
    everyMs: Record<string, number>
    /** The run before the range, for checks whose interval is longer than a bucket. */
    previous: Record<string, PreviousRun>
}

const SHAPES = {
    '24h': { bucketMs: HOUR, buckets: 24 },
    '30d': { bucketMs: DAY, buckets: 30 },
    '90d': { bucketMs: DAY, buckets: 90 },
} as const

type Row = {
    check_key: string
    bucket: number
    runs: number
    failures: number
    last_at?: number
    last_status?: string
}

/**
 * Runs and failures per check over a range, for the dashboard's uptime bars. The last 24
 * hours come from raw results by hour; longer ranges come from daily rollups, plus raw
 * results for the days that aren't rolled up yet (today, and any day the nightly job missed).
 * Reads are bounded by the range, never the whole history.
 */
export async function buildHistory(
    monitoring: Monitoring,
    db: D1Database,
    range: HistoryRange,
    now: number,
): Promise<History> {
    const { bucketMs, buckets } = SHAPES[range]
    const from =
        Math.floor(now / bucketMs) * bucketMs - (buckets - 1) * bucketMs
    const rows: Row[] = []

    if (bucketMs === HOUR) {
        rows.push(...(await rawBuckets(db, from, HOUR)))
    } else {
        const newest = await db
            .prepare(
                'SELECT MAX(date) AS date FROM rollup_days WHERE date >= ?',
            )
            .bind(utcDate(from))
            .first<{ date: string | null }>()
        // Days after the newest rolled-up one come from raw results.
        const rawFrom = newest?.date
            ? Math.max(from, Date.parse(`${newest.date}T00:00:00Z`) + DAY)
            : from
        const { results } = await db
            .prepare(
                "SELECT check_key, bucket, runs, failures FROM check_rollups WHERE granularity = 'day' AND bucket >= ? AND bucket < ?",
            )
            .bind(from, rawFrom)
            .all<Row>()
        rows.push(...results, ...(await rawBuckets(db, rawFrom, DAY)))
    }

    const known = new Set(monitoring.checks.map(check => check.key))
    const checks: Record<string, HistoryBucket[]> = {}
    for (const row of rows.sort((a, b) => a.bucket - b.bucket)) {
        // Results of checks that were removed from the configuration aren't shown.
        if (!known.has(row.check_key)) continue
        const list = checks[row.check_key] ?? []
        list.push({
            start: row.bucket,
            runs: row.runs,
            failures: row.failures,
            ...(row.last_at !== undefined && {
                lastAt: row.last_at,
                lastFailed: row.last_status === 'fail',
            }),
        })
        checks[row.check_key] = list
    }

    const everyMs = Object.fromEntries(
        monitoring.checks.map(check => [check.key, durationMs(check.every)]),
    )
    return {
        range,
        from,
        bucketMs,
        buckets,
        checks,
        everyMs,
        previous: await previousRuns(db, monitoring, from, bucketMs),
    }
}

/**
 * The latest run before `from` of each check that runs less often than once a bucket (a daily
 * check in the hourly view), so the first buckets of the range know a run covers them.
 * Reads at most one interval of raw results for those checks only.
 */
async function previousRuns(
    db: D1Database,
    monitoring: Monitoring,
    from: number,
    bucketMs: number,
): Promise<Record<string, PreviousRun>> {
    const sparse = monitoring.checks.filter(
        check => durationMs(check.every) > bucketMs,
    )
    if (sparse.length === 0) return {}
    const lookback = Math.max(...sparse.map(check => durationMs(check.every)))
    // With MAX(), SQLite takes the bare `status` from the same (latest) row.
    const { results } = await db
        .prepare(
            `SELECT check_key, MAX(ran_at) AS at, status FROM check_results
             WHERE ran_at < ? AND ran_at >= ? AND check_key IN (SELECT value FROM json_each(?))
             GROUP BY check_key`,
        )
        .bind(
            from,
            from - lookback * 1.1,
            JSON.stringify(sparse.map(check => check.key)),
        )
        .all<{ check_key: string; at: number; status: string }>()
    return Object.fromEntries(
        results.map(row => [
            row.check_key,
            { at: row.at, failed: row.status === 'fail' },
        ]),
    )
}

/** Raw results since `from`, counted per check and bucket. */
async function rawBuckets(db: D1Database, from: number, bucketMs: number) {
    const { results } = await db
        .prepare(
            `SELECT check_key, CAST(CAST(ran_at / ? AS INTEGER) * ? AS INTEGER) AS bucket, COUNT(*) AS runs,
                    SUM(CASE WHEN status = 'fail' THEN 1 ELSE 0 END) AS failures,
                    MAX(ran_at) AS last_at, status AS last_status
             FROM check_results WHERE ran_at >= ? GROUP BY check_key, bucket`,
        )
        .bind(bucketMs, bucketMs, from)
        .all<Row>()
    return results
}
