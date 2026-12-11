import { afterEach, describe, expect, it, vi } from 'vitest'
import { d1DatabaseKind, size } from '../src/worker/monitoring/checks/d1.ts'

const NOW = Date.UTC(2026, 11, 11, 12, 0)
const env = {
    CLOUDFLARE_ACCOUNT_ID: 'account',
    CLOUDFLARE_API_TOKEN: 'secret-token',
} as unknown as Env
const context = { env, signal: new AbortController().signal, now: NOW }

function stubD1(account: Record<string, unknown>) {
    const bodies: { variables: Record<string, unknown> }[] = []
    vi.stubGlobal('fetch', (_url: string, init: RequestInit = {}) => {
        bodies.push(JSON.parse(String(init.body)))
        return Promise.resolve(
            new Response(
                JSON.stringify({ data: { viewer: { accounts: [account] } } }),
            ),
        )
    })
    return bodies
}

afterEach(() => {
    vi.unstubAllGlobals()
})

describe('d1 database', () => {
    it('reports the size and the query load', async () => {
        const bodies = stubD1({
            storage: [{ max: { databaseSizeBytes: 2_481_152 } }],
            queries: [
                {
                    sum: {
                        readQueries: 31,
                        writeQueries: 9,
                        rowsRead: 40_210,
                        rowsWritten: 75,
                    },
                    quantiles: { queryBatchTimeMsP95: 12.06 },
                },
            ],
        })
        const outcome = await d1DatabaseKind.run(
            { databaseId: 'db-1', within: '1h' },
            context,
        )
        expect(outcome).toEqual({
            status: 'pass',
            message:
                '2.5 MB; 31 reads and 9 writes over the last hour, 95% within 12.1 ms',
            metrics: {
                sizeBytes: 2_481_152,
                readQueries: 31,
                writeQueries: 9,
                rowsRead: 40_210,
                rowsWritten: 75,
                queryTimeP95Ms: 12.1,
            },
        })
        const to = NOW - 5 * 60_000
        expect(bodies[0]?.variables).toEqual({
            account: 'account',
            database: 'db-1',
            sizeFrom: new Date(to - 86_400_000).toISOString(),
            from: new Date(to - 3_600_000).toISOString(),
            to: new Date(to).toISOString(),
        })
    })

    it('reads a quiet window as passing', async () => {
        stubD1({ storage: [{ max: { databaseSizeBytes: 900 } }], queries: [] })
        const outcome = await d1DatabaseKind.run(
            { databaseId: 'db-1', within: '1h' },
            context,
        )
        expect(outcome.status).toBe('pass')
        expect(outcome.message).toBe('900 bytes; no queries over the last hour')
    })

    it('fails without a size, which means a wrong ID or a deleted database', async () => {
        stubD1({ storage: [], queries: [] })
        await expect(
            d1DatabaseKind.run({ databaseId: 'db-x', within: '1h' }, context),
        ).resolves.toEqual({
            status: 'fail',
            message: 'No size reported for database db-x in the last day',
        })
    })

    it('formats sizes in decimal units', () => {
        expect(size(10_000_000_000)).toBe('10.0 GB')
        expect(size(1500)).toBe('1.5 kB')
    })
})
