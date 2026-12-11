import { afterEach, describe, expect, it, vi } from 'vitest'
import { age, queueKind } from '../src/worker/monitoring/checks/queues.ts'

const NOW = Date.UTC(2026, 11, 11, 12, 0)
const env = {
    CLOUDFLARE_ACCOUNT_ID: 'account',
    CLOUDFLARE_API_TOKEN: 'secret-token',
} as unknown as Env
const context = { env, signal: new AbortController().signal, now: NOW }

const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    })

type Request = { url: string; body: Record<string, unknown> }

function stubCloudflare({
    consumers = [{ type: 'worker' }],
    backlog = { backlog_count: 0, oldest_message_timestamp_ms: 0 },
    operations = [] as unknown[],
} = {}) {
    const requests: Request[] = []
    vi.stubGlobal('fetch', (url: string, init: RequestInit = {}) => {
        requests.push({
            url,
            body: init.body ? JSON.parse(String(init.body)) : {},
        })
        if (url.includes('/queues?'))
            return Promise.resolve(
                json({
                    success: true,
                    result: [
                        { queue_id: 'q1', queue_name: 'jobs', consumers },
                        { queue_id: 'q2', queue_name: 'other', consumers: [] },
                    ],
                    result_info: { total_pages: 1 },
                }),
            )
        if (url.endsWith('/queues/q1/metrics'))
            return Promise.resolve(
                json({
                    success: true,
                    result: { backlog_bytes: 0, ...backlog },
                }),
            )
        if (url.endsWith('/graphql'))
            return Promise.resolve(
                json({
                    data: {
                        viewer: {
                            accounts: [
                                {
                                    queueMessageOperationsAdaptiveGroups:
                                        operations,
                                },
                            ],
                        },
                    },
                }),
            )
        return Promise.resolve(json({ success: false }, 404))
    })
    return requests
}

const op = (
    actionType: string,
    count: number,
    outcome = '',
    avg = { lagTime: 0, retryCount: 0 },
) => ({ count, avg, dimensions: { actionType, outcome } })

afterEach(() => {
    vi.unstubAllGlobals()
})

describe('queue', () => {
    it('reports the backlog and what happened to messages over the window', async () => {
        const requests = stubCloudflare({
            backlog: {
                backlog_count: 3,
                oldest_message_timestamp_ms: NOW - 7 * 60_000,
            },
            operations: [
                op('WriteMessage', 10),
                op('ReadMessage', 8, '', { lagTime: 1000, retryCount: 0 }),
                op('ReadMessage', 2, '', { lagTime: 6000, retryCount: 2 }),
                op('DeleteMessage', 7, 'success'),
                op('DeleteMessage', 1, 'dlq'),
                op('DeleteMessage', 2, 'fail'),
            ],
        })
        const outcome = await queueKind.run(
            { queue: 'jobs', within: '1h' },
            context,
        )
        expect(outcome).toEqual({
            status: 'pass',
            message:
                '3 messages waiting, the oldest for 7 minutes; 7 delivered, 2 failed, 1 sent to the dead letter queue over the last hour',
            metrics: {
                backlog: 3,
                oldestMessageAgeMs: 7 * 60_000,
                consumers: 1,
                written: 10,
                delivered: 7,
                failed: 2,
                deadLettered: 1,
                lagMs: 2000,
                retriesPerMessage: 0.4,
            },
        })
        const query = requests.find(r => r.url.endsWith('/graphql'))
        // The window ends five minutes before the run; only this queue's operations.
        expect(query?.body.variables).toEqual({
            account: 'account',
            queue: 'q1',
            from: new Date(NOW - 5 * 60_000 - 3_600_000).toISOString(),
            to: new Date(NOW - 5 * 60_000).toISOString(),
        })
    })

    it('flags a queue without a consumer', async () => {
        stubCloudflare({ consumers: [] })
        const outcome = await queueKind.run(
            { queue: 'jobs', within: '1h' },
            context,
        )
        expect(outcome.status).toBe('pass')
        expect(outcome.message).toBe(
            'Nothing waiting; 0 delivered over the last hour; no consumer',
        )
        expect(outcome.metrics?.consumers).toBe(0)
        expect(outcome.components).toEqual([
            {
                name: 'Consumer',
                status: 'fail',
                message: 'No consumer is attached',
            },
        ])
    })

    it('fails when the queue is not in the account', async () => {
        stubCloudflare()
        await expect(
            queueKind.run({ queue: 'missing', within: '1h' }, context),
        ).resolves.toEqual({
            status: 'fail',
            message: "Queue missing isn't in the account",
        })
    })

    it('formats ages', () => {
        expect(age(60_000)).toBe('1 minute')
        expect(age(3 * 3_600_000)).toBe('3 hours')
        expect(age(3 * 86_400_000)).toBe('3 days')
    })
})
