/**
 * Hourly and daily rollups of check results, and pruning of old data.
 *
 * Raw results are kept for a short time; rollups keep the long-term history in a fraction
 * of the rows, so the dashboard never has to scan raw results for long ranges. A day is
 * rolled up once it is complete (UTC), and its raw results are only pruned after that.
 * Rolling a day up again replaces its rollups, so a rerun or catch-up is always safe.
 */

const HOUR = 3_600_000
const DAY = 86_400_000

/** Statements per D1 batch; rollups for a day are written in a few batches. */
const BATCH_SIZE = 100
/** Rows deleted per statement, so a large prune never runs as one long statement. */
const DELETE_CHUNK = 5_000

export const utcDate = (ms: number) => new Date(ms).toISOString().slice(0, 10)
const dayStart = (ms: number) => Math.floor(ms / DAY) * DAY

type ResultRow = {
    check_key: string
    ran_at: number
    status: 'pass' | 'fail'
    latency_ms: number | null
    metrics: string | null
}

type MetricSummary = { min: number; avg: number; max: number; last: number }

export type Rollup = {
    checkKey: string
    granularity: 'hour' | 'day'
    bucket: number
    runs: number
    passes: number
    failures: number
    latencyMin: number | null
    latencyAvg: number | null
    latencyMax: number | null
    latencyP95: number | null
    metrics: Record<string, MetricSummary> | null
}

/** Adds `value` to the list under `key`. */
function append<K, V>(map: Map<K, V[]>, key: K, value: V) {
    const list = map.get(key)
    if (list) list.push(value)
    else map.set(key, [value])
}

/** Nearest-rank percentile of sorted values. */
function percentile(sorted: number[], p: number) {
    if (sorted.length === 0) return null
    const rank = Math.ceil((p / 100) * sorted.length)
    return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] ?? null
}

const round = (value: number) => Math.round(value * 1000) / 1000

/** Summarizes results (oldest first) into one rollup. */
export function summarize(
    checkKey: string,
    granularity: 'hour' | 'day',
    bucket: number,
    rows: ResultRow[],
): Rollup {
    const latencies = rows
        .map(row => row.latency_ms)
        .filter((value): value is number => value !== null)
        .sort((a, b) => a - b)

    const values = new Map<string, number[]>()
    for (const row of rows) {
        if (!row.metrics) continue
        for (const [name, value] of Object.entries(
            JSON.parse(row.metrics) as Record<string, number>,
        )) {
            if (typeof value !== 'number' || !Number.isFinite(value)) continue
            append(values, name, value)
        }
    }
    const metrics: Record<string, MetricSummary> = {}
    for (const [name, list] of values) {
        metrics[name] = {
            min: Math.min(...list),
            avg: round(
                list.reduce((sum, value) => sum + value, 0) / list.length,
            ),
            max: Math.max(...list),
            last: list.at(-1) as number,
        }
    }

    const passes = rows.filter(row => row.status === 'pass').length
    return {
        checkKey,
        granularity,
        bucket,
        runs: rows.length,
        passes,
        failures: rows.length - passes,
        latencyMin: latencies[0] ?? null,
        latencyAvg:
            latencies.length > 0
                ? round(
                      latencies.reduce((sum, value) => sum + value, 0) /
                          latencies.length,
                  )
                : null,
        latencyMax: latencies.at(-1) ?? null,
        latencyP95: percentile(latencies, 95),
        metrics: values.size > 0 ? metrics : null,
    }
}

/** Builds the hourly and daily rollups of one UTC day (`YYYY-MM-DD`) and records the day. */
export async function rollUpDay(db: D1Database, date: string, now: number) {
    const start = Date.parse(`${date}T00:00:00Z`)
    const { results } = await db
        .prepare(
            'SELECT check_key, ran_at, status, latency_ms, metrics FROM check_results WHERE ran_at >= ? AND ran_at < ? ORDER BY ran_at',
        )
        .bind(start, start + DAY)
        .all<ResultRow>()

    const byCheck = new Map<string, ResultRow[]>()
    for (const row of results) {
        append(byCheck, row.check_key, row)
    }
    const rollups: Rollup[] = []
    for (const [checkKey, rows] of byCheck) {
        rollups.push(summarize(checkKey, 'day', start, rows))
        const byHour = new Map<number, ResultRow[]>()
        for (const row of rows) {
            append(byHour, Math.floor(row.ran_at / HOUR) * HOUR, row)
        }
        for (const [hour, list] of byHour)
            rollups.push(summarize(checkKey, 'hour', hour, list))
    }

    const statements = [
        // Replaces an earlier rollup of the same day, including checks that no longer ran.
        db
            .prepare(
                "DELETE FROM check_rollups WHERE (granularity = 'day' AND bucket = ?) OR (granularity = 'hour' AND bucket >= ? AND bucket < ?)",
            )
            .bind(start, start, start + DAY),
        ...rollups.map(rollup =>
            db
                .prepare(
                    `INSERT INTO check_rollups (check_key, granularity, bucket, runs, passes, failures, latency_min, latency_avg, latency_max, latency_p95, metrics)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .bind(
                    rollup.checkKey,
                    rollup.granularity,
                    rollup.bucket,
                    rollup.runs,
                    rollup.passes,
                    rollup.failures,
                    rollup.latencyMin,
                    rollup.latencyAvg,
                    rollup.latencyMax,
                    rollup.latencyP95,
                    rollup.metrics ? JSON.stringify(rollup.metrics) : null,
                ),
        ),
    ]
    // The day only counts as rolled up once every batch went through.
    for (let i = 0; i < statements.length; i += BATCH_SIZE) {
        await db.batch(statements.slice(i, i + BATCH_SIZE))
    }
    await db
        .prepare(
            'INSERT OR REPLACE INTO rollup_days (date, built_at, results) VALUES (?, ?, ?)',
        )
        .bind(date, now, results.length)
        .run()
    return { results: results.length, rollups: rollups.length }
}

/** Deletes rows matching `where` in chunks; returns how many were deleted. */
async function deleteInChunks(
    db: D1Database,
    table: string,
    where: string,
    params: unknown[],
) {
    let deleted = 0
    for (;;) {
        const { meta } = await db
            .prepare(
                `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${where} LIMIT ${DELETE_CHUNK})`,
            )
            .bind(...params)
            .run()
        const changes = meta.changes ?? 0
        deleted += changes
        if (changes < DELETE_CHUNK) return deleted
    }
}

export type MaintenanceResult = {
    rolledUp: string[]
    rolledUpResults: number
    deletedResults: number
    deletedHourly: number
}

/**
 * Rolls up every complete day that still has raw results and isn't rolled up yet, then
 * deletes raw results older than `keepRawDays` (never from a day that isn't rolled up) and
 * hourly rollups older than `keepHourlyDays`. Daily rollups are kept indefinitely.
 */
export async function maintainHistory(
    db: D1Database,
    {
        now,
        keepRawDays,
        keepHourlyDays,
    }: { now: number; keepRawDays: number; keepHourlyDays: number },
): Promise<MaintenanceResult> {
    const today = dayStart(now)
    const oldest = await db
        .prepare('SELECT MIN(ran_at) AS ran_at FROM check_results')
        .first<{ ran_at: number | null }>()
    const { results: built } = await db
        .prepare('SELECT date FROM rollup_days WHERE date >= ?')
        .bind(utcDate(oldest?.ran_at ?? today))
        .all<{ date: string }>()
    const done = new Set(built.map(row => row.date))

    const pending: string[] = []
    if (oldest?.ran_at != null) {
        for (let day = dayStart(oldest.ran_at); day < today; day += DAY) {
            const date = utcDate(day)
            if (!done.has(date)) pending.push(date)
        }
    }
    let rolledUpResults = 0
    for (const date of pending) {
        rolledUpResults += (await rollUpDay(db, date, now)).results
    }

    // Raw results go once they're old enough and their day is rolled up (all are, by now).
    const rawCutoff = today - keepRawDays * DAY
    const deletedResults = await deleteInChunks(
        db,
        'check_results',
        'ran_at < ?',
        [rawCutoff],
    )
    const deletedHourly = await deleteInChunks(
        db,
        'check_rollups',
        "granularity = 'hour' AND bucket < ?",
        [today - keepHourlyDays * DAY],
    )
    return { rolledUp: pending, rolledUpResults, deletedResults, deletedHourly }
}
