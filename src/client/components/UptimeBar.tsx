import type { InferResponseType } from 'hono/client'
import type { api } from '../api.ts'

type History = InferResponseType<typeof api.history.$get, 200>

type CellState =
    | 'empty'
    | 'idle'
    | 'idle-failing'
    | 'good'
    | 'warning'
    | 'critical'

/** A run counts for the check's interval plus this much, so a late run doesn't leave a gap. */
const graceMs = (everyMs: number) => Math.max(everyMs * 0.1, 5 * 60_000)

function intervalLabel(everyMs: number) {
    if (everyMs >= 86_400_000) return 'daily'
    if (everyMs >= 3_600_000) return 'hourly'
    return `every ${Math.round(everyMs / 60_000)} min`
}

export const RANGE_LABELS = {
    '24h': 'the last 24 hours',
    '30d': 'the last 30 days',
    '90d': 'the last 90 days',
} as const

function bucketLabel(start: number, bucketMs: number) {
    const date = new Date(start)
    return bucketMs < 86_400_000
        ? `${date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}–${new Date(start + bucketMs).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`
        : date.toLocaleDateString(undefined, {
              month: 'short',
              day: 'numeric',
              timeZone: 'UTC',
          })
}

/** "100%", "99.86%", "0%": exact 100% only when nothing failed. */
function percent(passes: number, runs: number) {
    if (passes === runs) return '100%'
    const value = Math.floor((passes / runs) * 10_000) / 100
    return `${value}%`
}

/**
 * One cell per hour or day: all passing, some failing, or all failing. A cell without runs is
 * "idle" (a lighter shade of the last run's result) when no run was due, because the check
 * runs less often than once a cell and its last run still covers it; it's empty (no data)
 * otherwise: before the check's first run, or when a run is overdue.
 * The share of passing runs is written next to it, and every cell has a text tooltip, so
 * the colors are never the only signal.
 */
export function UptimeBar({
    history,
    checkKey,
}: {
    history: History
    checkKey: string
}) {
    const buckets = history.checks[checkKey]
    const everyMs = history.everyMs[checkKey]
    const byStart = new Map(
        (buckets ?? []).map(bucket => [bucket.start, bucket]),
    )
    // Until when the latest run covers the check, and whether it failed.
    const previous = history.previous[checkKey]
    let coveredUntil =
        previous && everyMs
            ? previous.at + everyMs + graceMs(everyMs)
            : Number.NEGATIVE_INFINITY
    let coveredFailed = previous?.failed ?? false
    const cells = Array.from({ length: history.buckets }, (_, i) => {
        const start = history.from + i * history.bucketMs
        const bucket = byStart.get(start)
        let state: CellState
        if (bucket) {
            state =
                bucket.failures === 0
                    ? 'good'
                    : bucket.failures === bucket.runs
                      ? 'critical'
                      : 'warning'
            if (everyMs) {
                const lastAt = bucket.lastAt ?? start + history.bucketMs
                coveredUntil = lastAt + everyMs + graceMs(everyMs)
                coveredFailed =
                    bucket.lastFailed ?? bucket.failures === bucket.runs
            }
        } else if (start < coveredUntil) {
            state = coveredFailed ? 'idle-failing' : 'idle'
        } else {
            state = 'empty'
        }
        return { start, bucket, state }
    })
    const runs = (buckets ?? []).reduce((sum, b) => sum + b.runs, 0)
    const failures = (buckets ?? []).reduce((sum, b) => sum + b.failures, 0)
    const failingCells = cells.filter(cell => (cell.bucket?.failures ?? 0) > 0)
    const range =
        RANGE_LABELS[history.range as keyof typeof RANGE_LABELS] ??
        history.range
    const summary =
        runs === 0
            ? `No runs in ${range}`
            : `${percent(runs - failures, runs)} of runs passed in ${range}${failingCells.length > 0 ? `, failures in ${failingCells.length} ${history.bucketMs < 86_400_000 ? 'hour' : 'day'}${failingCells.length === 1 ? '' : 's'}` : ''}`

    return (
        <div className="uptime">
            <div
                className={`uptime-bar uptime-bar-${history.buckets > 30 ? 'dense' : 'wide'}`}
                role="img"
                aria-label={summary}
            >
                {cells.map(({ start, bucket, state }) => {
                    const label = bucketLabel(start, history.bucketMs)
                    return (
                        <span
                            key={start}
                            className={`uptime-cell uptime-${state}`}
                            title={
                                bucket
                                    ? `${label}: ${bucket.failures === 0 ? 'all' : bucket.runs - bucket.failures} of ${bucket.runs} ${bucket.runs === 1 ? 'run' : 'runs'} passed`
                                    : state === 'empty'
                                      ? `${label}: no data`
                                      : `${label}: no run due (runs ${intervalLabel(everyMs ?? 0)}); the last run ${state === 'idle' ? 'passed' : 'failed'}`
                            }
                        />
                    )
                })}
            </div>
            <span className="uptime-value">
                {runs === 0 ? '—' : percent(runs - failures, runs)}
            </span>
        </div>
    )
}
