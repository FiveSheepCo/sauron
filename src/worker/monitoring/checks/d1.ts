import { graphql } from '../cloudflare.ts'
import { type CheckOptions, defineCheck } from '../definitions.ts'
import { type Duration, durationMs } from '../duration.ts'
import { lastWindow, plural } from './cloudflare.ts'
import type { CheckKind } from './types.ts'

export type D1DatabaseParams = {
    /** The database's ID (a UUID), as in the Worker's D1 binding. */
    databaseId: string
    /** Window the query counts cover, ending five minutes before the run. */
    within: Duration
}

/** D1 analytics arrive with a few minutes' delay. */
const ANALYTICS_DELAY_MS = 5 * 60_000

/** How far back to look for the newest size sample: D1 doesn't report it for every hour. */
const SIZE_LOOKBACK_MS = 86_400_000

/** "3.1 MB", "2.4 GB": a size, for messages (decimal units, as Cloudflare's limits are). */
export function size(bytes: number) {
    const units = ['bytes', 'kB', 'MB', 'GB', 'TB']
    let value = bytes
    let unit = 0
    while (value >= 1000 && unit < units.length - 1) {
        value /= 1000
        unit++
    }
    return unit === 0 ? `${bytes} bytes` : `${value.toFixed(1)} ${units[unit]}`
}

/**
 * A D1 database's size and query load from GraphQL (`d1StorageAdaptiveGroups`,
 * `d1AnalyticsAdaptiveGroups`). D1 caps a database's size (10 GB on Workers Paid), and
 * writes fail once it's full, so size is the metric to alert on. The check fails when no
 * size has been reported for a day (a wrong ID, or a deleted database); rules on its metrics
 * raise the alerts:
 * - `sizeBytes`: the newest reported size
 * - `readQueries`, `writeQueries`, `rowsRead`, `rowsWritten`: over the window
 * - `queryTimeP95Ms`: 95th percentile time of a query batch over the window (0 without
 *   queries)
 */
export const d1DatabaseKind: CheckKind<D1DatabaseParams> = {
    integrations: ['cloudflareApi'],
    async run(params, { env, signal, now }) {
        const to = now - ANALYTICS_DELAY_MS
        const from = to - durationMs(params.within)
        const account = await graphql<{
            storage: { max: { databaseSizeBytes: number } }[]
            queries: {
                sum: {
                    readQueries: number
                    writeQueries: number
                    rowsRead: number
                    rowsWritten: number
                }
                quantiles: { queryBatchTimeMsP95: number }
            }[]
        }>(
            env,
            `query ($account: String!, $database: String!, $sizeFrom: Time!, $from: Time!, $to: Time!) {
                viewer { accounts(filter: { accountTag: $account }) {
                    storage: d1StorageAdaptiveGroups(
                        limit: 1
                        filter: { databaseId: $database, datetime_geq: $sizeFrom, datetime_lt: $to }
                        orderBy: [datetimeHour_DESC]
                    ) { max { databaseSizeBytes } dimensions { datetimeHour } }
                    queries: d1AnalyticsAdaptiveGroups(
                        limit: 1
                        filter: { databaseId: $database, datetime_geq: $from, datetime_lt: $to }
                    ) {
                        sum { readQueries writeQueries rowsRead rowsWritten }
                        quantiles { queryBatchTimeMsP95 }
                    }
                } }
            }`,
            {
                database: params.databaseId,
                sizeFrom: new Date(to - SIZE_LOOKBACK_MS).toISOString(),
                from: new Date(from).toISOString(),
                to: new Date(to).toISOString(),
            },
            signal,
        )

        const sizeBytes = account.storage[0]?.max.databaseSizeBytes
        if (sizeBytes === undefined)
            return {
                status: 'fail',
                message: `No size reported for database ${params.databaseId} in the last day`,
            }
        const sums = account.queries[0]?.sum
        const readQueries = sums?.readQueries ?? 0
        const writeQueries = sums?.writeQueries ?? 0
        const queryTimeP95Ms =
            Math.round(
                (account.queries[0]?.quantiles.queryBatchTimeMsP95 ?? 0) * 10,
            ) / 10
        const load =
            readQueries + writeQueries === 0
                ? `no queries over ${lastWindow(params.within)}`
                : `${plural(readQueries, 'read')} and ${plural(writeQueries, 'write')} over ${lastWindow(params.within)}, 95% within ${queryTimeP95Ms} ms`
        return {
            status: 'pass',
            message: `${size(sizeBytes)}; ${load}`,
            metrics: {
                sizeBytes,
                readQueries,
                writeQueries,
                rowsRead: sums?.rowsRead ?? 0,
                rowsWritten: sums?.rowsWritten ?? 0,
                queryTimeP95Ms,
            },
        }
    },
}

export function d1Database(
    id: string,
    options: Pick<D1DatabaseParams, 'databaseId'> &
        Partial<D1DatabaseParams> &
        CheckOptions,
) {
    const { databaseId, within = '1h', ...check } = options
    return defineCheck(id, 'd1Database', { databaseId, within }, check)
}
