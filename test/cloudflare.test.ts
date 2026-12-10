import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    aiGatewayErrors,
    aiGatewayErrorsKind,
    classifyStatus,
    cloudflareInventoryKind,
    workerErrors,
    workerErrorsKind,
} from '../src/worker/monitoring/checks/cloudflare.ts'
import { reachability } from '../src/worker/monitoring/checks/reachability.ts'
import { consecutiveFailures } from '../src/worker/monitoring/conditions.ts'
import { defineMonitoring } from '../src/worker/monitoring/config.ts'
import { email, rule, service } from '../src/worker/monitoring/definitions.ts'

const NOW = Date.UTC(2026, 10, 11, 12, 0)
const env = {
    CLOUDFLARE_ACCOUNT_ID: 'account',
    CLOUDFLARE_API_TOKEN: 'secret-token',
} as unknown as Env
const context = { env, signal: new AbortController().signal, now: NOW }

type Request = { url: string; body: Record<string, unknown> }

function stubFetch(respond: (request: Request) => Response) {
    const requests: Request[] = []
    vi.stubGlobal('fetch', (url: string, init: RequestInit = {}) => {
        const request = {
            url,
            body: init.body ? JSON.parse(String(init.body)) : {},
        }
        requests.push(request)
        return Promise.resolve(respond(request))
    })
    return requests
}

const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    })

afterEach(() => {
    vi.unstubAllGlobals()
})

describe('worker errors', () => {
    /** Answers 40 requests, of which 3 failed (the query with the extra error filter). */
    const telemetry = (request: Request) => {
        const filters = (request.body.parameters as { filters: unknown[] })
            .filters
        const count = filters.some(
            filter => (filter as { kind?: string }).kind === 'group',
        )
            ? 3
            : 40
        return json({
            success: true,
            result: { calculations: [{ aggregates: [{ count }] }] },
        })
    }

    it('counts requests and failures over the window, one event per invocation', async () => {
        const requests = stubFetch(telemetry)
        const outcome = await workerErrorsKind.run(
            {
                script: 'billing',
                urlPrefix: 'https://billing.example.com/notification',
                within: '1h',
            },
            context,
        )
        expect(outcome).toEqual({
            status: 'pass',
            message: '3 errors in 40 requests over the last hour',
            metrics: { requests: 40, errors: 3, errorRate: 0.075 },
        })

        expect(requests).toHaveLength(2)
        const [first] = requests
        if (!first) throw new Error('No request sent')
        expect(first.url).toBe(
            'https://api.cloudflare.com/client/v4/accounts/account/workers/observability/telemetry/query',
        )
        // The window ends a minute before the run.
        expect(first.body.timeframe).toEqual({
            from: NOW - 60_000 - 3_600_000,
            to: NOW - 60_000,
        })
        expect(
            (first.body.parameters as { filters: unknown[] }).filters,
        ).toEqual([
            {
                key: '$workers.scriptName',
                operation: 'eq',
                type: 'string',
                value: 'billing',
            },
            {
                key: '$metadata.type',
                operation: 'eq',
                type: 'string',
                value: 'cf-worker-event',
            },
            {
                key: '$workers.eventType',
                operation: 'eq',
                type: 'string',
                value: 'fetch',
            },
            {
                key: '$workers.event.request.url',
                operation: 'starts_with',
                type: 'string',
                value: 'https://billing.example.com/notification',
            },
        ])
    })

    it('reads quiet windows as passing', async () => {
        stubFetch(request =>
            request.url.endsWith('/graphql')
                ? json({
                      data: {
                          viewer: {
                              accounts: [{ workersInvocationsAdaptive: [] }],
                          },
                      },
                  })
                : json({
                      success: true,
                      result: { calculations: [{ aggregates: [] }] },
                  }),
        )
        expect(
            await workerErrorsKind.run(
                { script: 'assistant', within: '15m' },
                context,
            ),
        ).toMatchObject({
            message: 'No errors in 0 requests over the last 15 minutes',
            metrics: { requests: 0, errors: 0, errorRate: 0 },
        })
    })

    it('notices when Observability is off for the Worker', async () => {
        stubFetch(request =>
            request.url.endsWith('/graphql')
                ? json({
                      data: {
                          viewer: {
                              accounts: [
                                  {
                                      workersInvocationsAdaptive: [
                                          { sum: { requests: 12 } },
                                      ],
                                  },
                              ],
                          },
                      },
                  })
                : json({
                      success: true,
                      result: { calculations: [{ aggregates: [] }] },
                  }),
        )
        expect(
            await workerErrorsKind.run(
                { script: 'analytics', within: '1h' },
                context,
            ),
        ).toEqual({
            status: 'fail',
            message:
                'Workers Observability is off for analytics: it had requests, but no events',
        })
    })

    it('fails without leaking the token when the query is rejected', async () => {
        stubFetch(() =>
            json(
                { success: false, errors: [{ code: 10000, message: 'Auth' }] },
                403,
            ),
        )
        const run = workerErrorsKind.run(
            { script: 'assistant', within: '1h' },
            context,
        )
        await expect(run).rejects.toThrow(
            'Workers Observability query failed with HTTP 403 (error 10000)',
        )
        await expect(run).rejects.not.toThrow(/secret-token/)
    })

    it('retries once when Cloudflare fails on its side', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout'] })
        try {
            let failed = 0
            const requests = stubFetch(request => {
                // The first query fails once with a server error, as on 2026-11-11.
                if (failed === 0) {
                    failed++
                    return json({ success: false, errors: [] }, 500)
                }
                return telemetry(request)
            })
            const run = workerErrorsKind.run(
                { script: 'assistant', within: '1h' },
                context,
            )
            await vi.runAllTimersAsync()
            await expect(run).resolves.toMatchObject({
                status: 'pass',
                metrics: { requests: 40, errors: 3 },
            })
            expect(requests).toHaveLength(3)

            // Failing twice in a row is a real failure.
            stubFetch(() => json({ success: false, errors: [] }, 500))
            const failing = workerErrorsKind.run(
                { script: 'assistant', within: '1h' },
                context,
            )
            const settled = expect(failing).rejects.toThrow(
                'Workers Observability query failed with HTTP 500',
            )
            await vi.runAllTimersAsync()
            await settled
        } finally {
            vi.useRealTimers()
        }
    })
})

describe('AI Gateway errors', () => {
    it('sorts responses into failures and problems caused by the request', () => {
        expect(classifyStatus(200)).toBe('ok')
        expect(classifyStatus(400)).toBe('rejected')
        expect(classifyStatus(401)).toBe('credentials')
        expect(classifyStatus(402)).toBe('credentials')
        expect(classifyStatus(403)).toBe('moderated')
        expect(classifyStatus(408)).toBe('failed')
        expect(classifyStatus(429)).toBe('failed')
        expect(classifyStatus(499)).toBe('canceled')
        expect(classifyStatus(502)).toBe('failed')
    })

    it('counts failures and shows every non-success status code', async () => {
        const requests = stubFetch(() =>
            json({
                data: {
                    viewer: {
                        accounts: [
                            {
                                aiGatewayRequestsAdaptiveGroups: [
                                    {
                                        count: 20,
                                        dimensions: { statusCode: 200 },
                                    },
                                    {
                                        count: 4,
                                        dimensions: { statusCode: 403 },
                                    },
                                    {
                                        count: 2,
                                        dimensions: { statusCode: 502 },
                                    },
                                    {
                                        count: 1,
                                        dimensions: { statusCode: 499 },
                                    },
                                    {
                                        count: 1,
                                        dimensions: { statusCode: 400 },
                                    },
                                    {
                                        count: 1,
                                        dimensions: { statusCode: 502 },
                                    },
                                ],
                            },
                        ],
                    },
                },
            }),
        )
        const outcome = await aiGatewayErrorsKind.run(
            { gateway: 'chat', within: '1h' },
            context,
        )
        expect(outcome).toEqual({
            status: 'pass',
            message:
                '3 failed in 29 requests over the last hour (4 flagged by moderation, 1 invalid)',
            metrics: {
                requests: 29,
                failed: 3,
                credentialErrors: 0,
                moderated: 4,
                rejected: 1,
                failureRate: 0.103,
            },
            components: [
                { name: 'HTTP 400 ×1', status: 'pass' },
                { name: 'HTTP 403 ×4', status: 'pass' },
                { name: 'HTTP 499 ×1', status: 'pass' },
                { name: 'HTTP 502 ×3', status: 'fail' },
            ],
        })
        // The window ends five minutes before the run.
        expect(requests[0]?.body.variables).toEqual({
            account: 'account',
            gateway: 'chat',
            from: new Date(NOW - 300_000 - 3_600_000).toISOString(),
            to: new Date(NOW - 300_000).toISOString(),
        })
    })

    it('fails with the query error when GraphQL rejects the query', async () => {
        stubFetch(() =>
            json({ data: null, errors: [{ message: 'unknown field' }] }),
        )
        await expect(
            aiGatewayErrorsKind.run({ gateway: 'chat', within: '1h' }, context),
        ).rejects.toThrow('Cloudflare analytics query failed: unknown field')
    })
})

describe('Cloudflare inventory', () => {
    const monitoring = defineMonitoring({
        dashboardUrl: 'https://sauron.example.com',
        defaults: {
            rules: [rule('down', consecutiveFailures(3), 'critical')],
            resolveAfter: 3,
            remindEvery: '24h',
            timeout: '10s',
        },
        notify: [
            email({
                from: { email: 'a@example.com', name: 'Sauron' },
                to: ['b@example.com'],
            }),
        ],
        services: [
            service('api', {
                name: 'API',
                checks: [
                    workerErrors('errors', { script: 'api', every: '5m' }),
                    aiGatewayErrors('ai', { gateway: 'main', every: '5m' }),
                ],
            }),
            service('site', {
                name: 'Site',
                workers: ['site'],
                checks: [
                    reachability('home', {
                        url: 'https://example.com/',
                        expectStatus: 200,
                        every: '5m',
                    }),
                ],
            }),
        ],
    })

    function stubAccount(workers: string[], gateways: string[]) {
        return stubFetch(request => {
            const items = request.url.includes('/workers/scripts')
                ? workers
                : gateways
            return json({
                success: true,
                result: items.map(id => ({ id })),
                result_info: { page: 1, total_pages: 1 },
            })
        })
    }
    const run = (ignoreWorkers: Record<string, string> = {}) =>
        cloudflareInventoryKind.run(
            { ignoreWorkers, ignoreGateways: {} },
            { ...context, monitoring },
        )

    it('passes when every Worker and gateway is monitored or ignored', async () => {
        stubAccount(['api', 'site', 'api-dev'], ['main'])
        expect(await run({ 'api-dev': 'Development', old: 'Gone' })).toEqual({
            status: 'pass',
            message:
                'All 3 Workers and 1 AI Gateway are monitored or ignored; ignored but gone: Worker old',
            metrics: { workers: 3, gateways: 1, unmonitored: 0, missing: 0 },
        })
    })

    it('names Workers and gateways nobody covers, and configured ones that are gone', async () => {
        stubAccount(['api', 'new-service'], ['main', 'other'])
        expect(await run()).toEqual({
            status: 'fail',
            message:
                'Not monitored: Worker new-service, AI Gateway other; not in the account: Worker site',
            metrics: { workers: 2, gateways: 2, unmonitored: 2, missing: 1 },
            components: [
                {
                    name: 'Worker new-service',
                    status: 'fail',
                    message: 'Not monitored and not ignored',
                },
                {
                    name: 'AI Gateway other',
                    status: 'fail',
                    message: 'Not monitored and not ignored',
                },
                {
                    name: 'Worker site',
                    status: 'fail',
                    message: 'Configured, but not in the account',
                },
            ],
        })
    })
})
