import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    workersAiUsage,
    workersAiUsageKind,
} from '../src/worker/monitoring/checks/workersAi.ts'

const NOW = Date.UTC(2026, 11, 11, 12, 0)
const env = {
    CLOUDFLARE_ACCOUNT_ID: 'account',
    CLOUDFLARE_API_TOKEN: 'secret-token',
} as unknown as Env
const context = { env, signal: new AbortController().signal, now: NOW }

function stubUsage(rows: unknown[]) {
    const bodies: { variables: { filter: Record<string, unknown> } }[] = []
    vi.stubGlobal('fetch', (_url: string, init: RequestInit = {}) => {
        bodies.push(JSON.parse(String(init.body)))
        return Promise.resolve(
            new Response(
                JSON.stringify({
                    data: {
                        viewer: {
                            accounts: [{ aiInferenceAdaptiveGroups: rows }],
                        },
                    },
                }),
            ),
        )
    })
    return bodies
}

const row = (
    modelId: string,
    count: number,
    neurons: number,
    errorCode = 0,
) => ({
    count,
    sum: { totalNeurons: neurons },
    dimensions: { modelId, errorCode },
})

afterEach(() => {
    vi.unstubAllGlobals()
})

describe('workers AI usage', () => {
    it('sums neurons per model over the UTC day so far', async () => {
        const bodies = stubUsage([
            row('@cf/a', 10, 1200.4),
            row('@cf/a', 2, 0, 3040),
            row('@cf/b', 5, 300.2),
        ])
        const outcome = await workersAiUsageKind.run({}, context)
        expect(outcome).toEqual({
            status: 'pass',
            message: '1,501 neurons in 17 requests today (UTC), 2 failed',
            metrics: { neurons: 1501, requests: 17, errors: 2 },
            components: [
                {
                    name: '@cf/a',
                    status: 'fail',
                    detail: '12 requests, 1,200 neurons',
                    message: '2 requests failed',
                },
                {
                    name: '@cf/b',
                    status: 'pass',
                    detail: '5 requests, 300 neurons',
                },
            ],
        })
        expect(bodies[0]?.variables.filter).toEqual({
            datetime_geq: '2026-12-11T00:00:00.000Z',
            datetime_lt: new Date(NOW - 5 * 60_000).toISOString(),
        })
    })

    it('can cover a window and only some models', async () => {
        const bodies = stubUsage([])
        const outcome = await workersAiUsageKind.run(
            { within: '1h', models: ['@cf/a'] },
            context,
        )
        expect(outcome).toEqual({
            status: 'pass',
            message: 'No requests over the last hour',
            metrics: { neurons: 0, requests: 0, errors: 0 },
        })
        expect(bodies[0]?.variables.filter.modelId_in).toEqual(['@cf/a'])
    })

    it('keeps optional parameters out of the definition', () => {
        expect(workersAiUsage('ai', { every: '1h' }).params).toEqual({})
    })
})
