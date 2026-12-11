import { afterEach, describe, expect, it, vi } from 'vitest'
import { cronRuns, cronRunsKind } from '../src/worker/monitoring/checks/cron.ts'

const NOW = Date.UTC(2026, 11, 11, 12, 0)
const env = {
    CLOUDFLARE_ACCOUNT_ID: 'account',
    CLOUDFLARE_API_TOKEN: 'secret-token',
} as unknown as Env
const context = { env, signal: new AbortController().signal, now: NOW }

function stubRuns(runs: { cron: string; status: string; datetime: string }[]) {
    const bodies: Record<string, unknown>[] = []
    vi.stubGlobal('fetch', (_url: string, init: RequestInit = {}) => {
        bodies.push(JSON.parse(String(init.body)))
        return Promise.resolve(
            new Response(
                JSON.stringify({
                    data: {
                        viewer: {
                            accounts: [{ workersInvocationsScheduled: runs }],
                        },
                    },
                }),
            ),
        )
    })
    return bodies
}

const at = (hoursAgo: number) =>
    new Date(NOW - 5 * 60_000 - hoursAgo * 3_600_000).toISOString()

afterEach(() => {
    vi.unstubAllGlobals()
})

describe('cron runs', () => {
    it('counts runs and failures, newest first', async () => {
        const bodies = stubRuns([
            { cron: '0 * * * *', status: 'success', datetime: at(2) },
            { cron: '0 * * * *', status: 'exceededCpu', datetime: at(3) },
            { cron: '0 * * * *', status: 'success', datetime: at(4) },
        ])
        const outcome = await cronRunsKind.run(
            { script: 'jobs', cron: '0 * * * *', within: '1d' },
            context,
        )
        expect(outcome).toEqual({
            status: 'pass',
            message: '1 of 3 runs failed over the last day',
            metrics: { runs: 3, failed: 1, sinceLastRunMs: 2 * 3_600_000 },
            components: [{ name: 'exceededCpu ×1', status: 'fail' }],
        })
        expect(
            (bodies[0]?.variables as { filter?: unknown } | undefined)?.filter,
        ).toEqual({
            scriptName: 'jobs',
            cron: '0 * * * *',
            datetime_geq: new Date(NOW - 5 * 60_000 - 86_400_000).toISOString(),
            datetime_lt: new Date(NOW - 5 * 60_000).toISOString(),
        })
    })

    it('reports a window without runs', async () => {
        stubRuns([])
        const outcome = await cronRunsKind.run(
            { script: 'jobs', within: '1h' },
            context,
        )
        expect(outcome).toEqual({
            status: 'pass',
            message: 'No runs over the last hour',
            metrics: { runs: 0, failed: 0, sinceLastRunMs: 3_600_000 },
        })
    })

    it('defaults to a day and leaves the schedule out unless given', () => {
        expect(
            cronRuns('cron', { script: 'jobs', every: '1h' }).params,
        ).toEqual({ script: 'jobs', within: '1d' })
    })
})
