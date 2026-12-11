import { graphql, listQueues, queueBacklog } from '../cloudflare.ts'
import { type CheckOptions, defineCheck } from '../definitions.ts'
import { type Duration, durationMs } from '../duration.ts'
import { lastWindow, plural } from './cloudflare.ts'
import type { CheckComponent, CheckKind } from './types.ts'

export type QueueParams = {
    /** Queue name, such as `my-jobs`. */
    queue: string
    /** Window the message counts cover, ending five minutes before the run. */
    within: Duration
}

/** Queue analytics arrive with a few minutes' delay. */
const ANALYTICS_DELAY_MS = 5 * 60_000

/** "4 minutes", "3 hours": an age, for messages. */
export function age(ms: number) {
    const minutes = Math.floor(ms / 60_000)
    if (minutes < 120) return plural(minutes, 'minute')
    const hours = Math.floor(minutes / 60)
    if (hours < 48) return plural(hours, 'hour')
    return plural(Math.floor(hours / 24), 'day')
}

type OperationRow = {
    count: number
    avg: { lagTime: number; retryCount: number }
    dimensions: { actionType: string; outcome: string }
}

/**
 * A Cloudflare Queue: what's waiting now, and what happened to messages over the window.
 * The backlog comes from the queues API (current, best effort), the operations from GraphQL
 * (`queueMessageOperationsAdaptiveGroups`). The check fails when the queue doesn't exist or
 * the data can't be read; rules on its metrics raise the alerts:
 * - `backlog`: unacknowledged messages now
 * - `oldestMessageAgeMs`: how long the oldest of them has waited (0 when none)
 * - `consumers`: consumers attached (0 means nothing will ever process the backlog)
 * - `written`, `delivered`: messages sent to the queue and acknowledged, over the window
 * - `failed`, `deadLettered`: messages given up on after their retries, dropped or moved to
 *   the dead letter queue (`DeleteMessage` with outcome `fail` or `dlq`)
 * - `lagMs`: average time from writing a message to its delivery
 * - `retriesPerMessage`: average retries per delivered message
 *
 * Needs the token's Workers Metadata Read permission (queue list and backlog) and Account
 * Analytics Read (operations).
 */
export const queueKind: CheckKind<QueueParams> = {
    integrations: ['cloudflareApi'],
    async run(params, { env, signal, now }) {
        const queues = await listQueues(env, signal)
        const queue = queues.find(q => q.name === params.queue)
        if (!queue)
            return {
                status: 'fail',
                message: `Queue ${params.queue} isn't in the account`,
            }

        const to = now - ANALYTICS_DELAY_MS
        const from = to - durationMs(params.within)
        const [backlog, account] = await Promise.all([
            queueBacklog(env, queue.id, signal),
            graphql<{ queueMessageOperationsAdaptiveGroups: OperationRow[] }>(
                env,
                `query ($account: String!, $queue: String!, $from: Time!, $to: Time!) {
                    viewer { accounts(filter: { accountTag: $account }) {
                        queueMessageOperationsAdaptiveGroups(
                            limit: 100
                            filter: { queueId: $queue, datetime_geq: $from, datetime_lt: $to }
                        ) { count avg { lagTime retryCount } dimensions { actionType outcome } }
                    } }
                }`,
                {
                    queue: queue.id,
                    from: new Date(from).toISOString(),
                    to: new Date(to).toISOString(),
                },
                signal,
            ),
        ])

        let written = 0
        let delivered = 0
        let failed = 0
        let deadLettered = 0
        let reads = 0
        let lagTotal = 0
        let retryTotal = 0
        for (const row of account.queueMessageOperationsAdaptiveGroups) {
            const { actionType, outcome } = row.dimensions
            if (actionType === 'WriteMessage') written += row.count
            if (actionType === 'ReadMessage') {
                reads += row.count
                lagTotal += row.avg.lagTime * row.count
                retryTotal += row.avg.retryCount * row.count
            }
            if (actionType === 'DeleteMessage') {
                if (outcome === 'fail') failed += row.count
                else if (outcome === 'dlq') deadLettered += row.count
                else delivered += row.count
            }
        }

        const oldestMessageAgeMs =
            backlog.messages > 0 && backlog.oldestWrittenAt > 0
                ? Math.max(0, now - backlog.oldestWrittenAt)
                : 0
        const waiting =
            backlog.messages === 0
                ? 'Nothing waiting'
                : `${plural(backlog.messages, 'message')} waiting${oldestMessageAgeMs > 0 ? `, the oldest for ${age(oldestMessageAgeMs)}` : ''}`
        const lost = [
            failed > 0 && `${failed} failed`,
            deadLettered > 0 && `${deadLettered} sent to the dead letter queue`,
        ].filter(Boolean)
        const components: CheckComponent[] =
            queue.consumers === 0
                ? [
                      {
                          name: 'Consumer',
                          status: 'fail',
                          message: 'No consumer is attached',
                      },
                  ]
                : []

        return {
            status: 'pass',
            message: `${waiting}; ${delivered} delivered${lost.length > 0 ? `, ${lost.join(', ')}` : ''} over ${lastWindow(params.within)}${queue.consumers === 0 ? '; no consumer' : ''}`,
            metrics: {
                backlog: backlog.messages,
                oldestMessageAgeMs,
                consumers: queue.consumers,
                written,
                delivered,
                failed,
                deadLettered,
                lagMs: reads > 0 ? Math.round(lagTotal / reads) : 0,
                retriesPerMessage:
                    reads > 0
                        ? Math.round((retryTotal / reads) * 100) / 100
                        : 0,
            },
            ...(components.length > 0 && { components }),
        }
    },
}

export function queue(
    id: string,
    options: Pick<QueueParams, 'queue'> & Partial<QueueParams> & CheckOptions,
) {
    const { queue, within = '1h', ...check } = options
    return defineCheck(id, 'queue', { queue, within }, check)
}
