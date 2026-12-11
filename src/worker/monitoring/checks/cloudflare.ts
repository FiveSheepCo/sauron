import {
    countTelemetry,
    graphql,
    listAiGateways,
    listWorkers,
    type TelemetryFilter,
} from '../cloudflare.ts'
import type { Monitoring } from '../config.ts'
import { type CheckOptions, defineCheck } from '../definitions.ts'
import { type Duration, durationMs } from '../duration.ts'
import type { CheckComponent, CheckKind } from './types.ts'

/** "the last hour", "the last 15 minutes": for messages. */
export function lastWindow(within: Duration) {
    const minutes = durationMs(within) / 60_000
    if (minutes === 60) return 'the last hour'
    if (minutes % 1440 === 0)
        return minutes === 1440
            ? 'the last day'
            : `the last ${minutes / 1440} days`
    if (minutes % 60 === 0) return `the last ${minutes / 60} hours`
    return `the last ${minutes} minutes`
}

export const plural = (count: number, one: string, many = `${one}s`) =>
    `${count} ${count === 1 ? one : many}`

// Worker errors (Workers Observability)

export type WorkerErrorsParams = {
    /** Worker script name, such as `my-api`. */
    script: string
    /** Only requests whose URL starts with this, such as one route. */
    urlPrefix?: string
    /** Window the counts cover, ending a minute before the run. */
    within: Duration
}

/** Observability data arrives within seconds; a minute's margin keeps counts complete. */
const OBSERVABILITY_DELAY_MS = 60_000

/**
 * Outcomes that aren't errors: the invocation finished, or the client went away. Every other
 * outcome (`exception`, `exceededCpu`, `exceededMemory`, …) is the Worker failing.
 */
const HEALTHY_OUTCOMES = ['ok', 'canceled', 'responseStreamDisconnected']

/**
 * Counts a Worker's HTTP requests, and those that failed: a 5xx response, or an invocation
 * that ended in an exception or exceeded a limit. The check itself only fails when the
 * counts can't be read; rules on its metrics raise the alerts:
 * - `requests`, `errors`: counts over the window
 * - `errorRate`: errors ÷ requests (0 without requests)
 */
export const workerErrorsKind: CheckKind<WorkerErrorsParams> = {
    integrations: ['cloudflareApi'],
    async run(params, { env, signal, now }) {
        const to = now - OBSERVABILITY_DELAY_MS
        const from = to - durationMs(params.within)
        // One event per invocation (`cf-worker-event`); log lines carry the same fields.
        const requests: TelemetryFilter[] = [
            {
                key: '$workers.scriptName',
                operation: 'eq',
                type: 'string',
                value: params.script,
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
            ...(params.urlPrefix
                ? [
                      {
                          key: '$workers.event.request.url',
                          operation: 'starts_with',
                          type: 'string',
                          value: params.urlPrefix,
                      } as const,
                  ]
                : []),
        ]
        const failed: TelemetryFilter = {
            kind: 'group',
            filterCombination: 'or',
            filters: [
                {
                    key: '$workers.event.response.status',
                    operation: 'gte',
                    type: 'number',
                    value: 500,
                },
                {
                    kind: 'group',
                    filterCombination: 'and',
                    filters: HEALTHY_OUTCOMES.map(outcome => ({
                        key: '$workers.outcome',
                        operation: 'neq',
                        type: 'string',
                        value: outcome,
                    })),
                },
            ],
        }

        const [requestCount, errorCount] = await Promise.all([
            countTelemetry(env, { from, to, filters: requests }, signal),
            countTelemetry(
                env,
                { from, to, filters: [...requests, failed] },
                signal,
            ),
        ])
        // No events at all can also mean Observability is off for the Worker, which would read
        // as "no errors" forever. Analytics count every request either way.
        if (requestCount === 0 && !params.urlPrefix) {
            const invocations = await countInvocations(
                env,
                params.script,
                from,
                to,
                signal,
            )
            if (invocations > 0) {
                return {
                    status: 'fail',
                    message: `Workers Observability is off for ${params.script}: it had requests, but no events`,
                }
            }
        }
        const errorRate = requestCount > 0 ? errorCount / requestCount : 0
        return {
            status: 'pass',
            message: `${errorCount === 0 ? 'No' : errorCount} ${errorCount === 1 ? 'error' : 'errors'} in ${plural(requestCount, 'request')} over ${lastWindow(params.within)}`,
            metrics: {
                requests: requestCount,
                errors: errorCount,
                errorRate: Math.round(errorRate * 1000) / 1000,
            },
        }
    },
}

/** A Worker's request count from GraphQL Analytics, which doesn't depend on Observability. */
async function countInvocations(
    env: Env,
    script: string,
    from: number,
    to: number,
    signal: AbortSignal,
) {
    const account = await graphql<{
        workersInvocationsAdaptive: { sum: { requests: number } }[]
    }>(
        env,
        `query ($account: String!, $script: String!, $from: Time!, $to: Time!) {
            viewer { accounts(filter: { accountTag: $account }) {
                workersInvocationsAdaptive(
                    limit: 100
                    filter: { scriptName: $script, datetime_geq: $from, datetime_lt: $to }
                ) { sum { requests } }
            } }
        }`,
        {
            script,
            from: new Date(from).toISOString(),
            to: new Date(to).toISOString(),
        },
        signal,
    )
    return account.workersInvocationsAdaptive.reduce(
        (sum, row) => sum + row.sum.requests,
        0,
    )
}

export function workerErrors(
    id: string,
    options: Pick<WorkerErrorsParams, 'script'> &
        Partial<WorkerErrorsParams> &
        CheckOptions,
) {
    const { script, urlPrefix, within = '1h', ...check } = options
    return defineCheck(
        id,
        'workerErrors',
        { script, within, ...(urlPrefix !== undefined && { urlPrefix }) },
        check,
    )
}

// AI Gateway errors (GraphQL Analytics)

export type AiGatewayErrorsParams = {
    /** AI Gateway name, such as `my-gateway`. */
    gateway: string
    /** Window the counts cover, ending five minutes before the run. */
    within: Duration
}

/** AI Gateway analytics arrive with a few minutes' delay. */
const ANALYTICS_DELAY_MS = 5 * 60_000

/**
 * How a provider response through the gateway counts. On OpenRouter, a 403 means the input
 * was flagged by moderation and a 400 an invalid request: caused by what a user or app sent,
 * not a broken service, so they are shown but don't count as failures. 499 means the client
 * went away before the response.
 */
export function classifyStatus(
    status: number,
): 'ok' | 'failed' | 'credentials' | 'moderated' | 'rejected' | 'canceled' {
    if (status < 400) return 'ok'
    if (status === 401 || status === 402) return 'credentials'
    if (status === 403) return 'moderated'
    if (status === 499) return 'canceled'
    if (status === 408 || status === 429 || status >= 500) return 'failed'
    return 'rejected'
}

/**
 * Counts requests through an AI Gateway by the provider's response. The check itself only
 * fails when the counts can't be read; rules on its metrics raise the alerts:
 * - `requests`: every request in the window
 * - `failed`: the provider failed, timed out, rate-limited us, or rejected our key or credit
 * - `credentialErrors`: of those, 401 (key rejected) or 402 (out of credit)
 * - `moderated`, `rejected`: 403s and other 4xx caused by the request itself
 */
export const aiGatewayErrorsKind: CheckKind<AiGatewayErrorsParams> = {
    integrations: ['cloudflareApi'],
    async run(params, { env, signal, now }) {
        const to = now - ANALYTICS_DELAY_MS
        const from = to - durationMs(params.within)
        const account = await graphql<{
            aiGatewayRequestsAdaptiveGroups: {
                count: number
                dimensions: { statusCode: number }
            }[]
        }>(
            env,
            `query ($account: String!, $gateway: String!, $from: Time!, $to: Time!) {
                viewer { accounts(filter: { accountTag: $account }) {
                    aiGatewayRequestsAdaptiveGroups(
                        limit: 100
                        filter: { gateway: $gateway, datetime_geq: $from, datetime_lt: $to }
                    ) { count dimensions { statusCode } }
                } }
            }`,
            {
                gateway: params.gateway,
                from: new Date(from).toISOString(),
                to: new Date(to).toISOString(),
            },
            signal,
        )

        const byStatus = new Map<number, number>()
        for (const row of account.aiGatewayRequestsAdaptiveGroups) {
            const status = row.dimensions.statusCode
            byStatus.set(status, (byStatus.get(status) ?? 0) + row.count)
        }
        const totals = {
            ok: 0,
            failed: 0,
            credentials: 0,
            moderated: 0,
            rejected: 0,
            canceled: 0,
        }
        for (const [status, count] of byStatus)
            totals[classifyStatus(status)] += count
        const requests = Object.values(totals).reduce((sum, n) => sum + n, 0)
        const failed = totals.failed + totals.credentials

        // Each status code that isn't a success, as its own chip on the dashboard.
        const components: CheckComponent[] = [...byStatus]
            .filter(([status]) => classifyStatus(status) !== 'ok')
            .sort(([a], [b]) => a - b)
            .map(([status, count]) => {
                const kind = classifyStatus(status)
                return {
                    name: `HTTP ${status} ×${count}`,
                    status:
                        kind === 'failed' || kind === 'credentials'
                            ? 'fail'
                            : 'pass',
                }
            })

        const notes = [
            totals.moderated > 0 && `${totals.moderated} flagged by moderation`,
            totals.rejected > 0 && `${totals.rejected} invalid`,
        ].filter(Boolean)
        return {
            status: 'pass',
            message: `${failed === 0 ? 'No failures' : `${failed} failed`} in ${plural(requests, 'request')} over ${lastWindow(params.within)}${notes.length > 0 ? ` (${notes.join(', ')})` : ''}`,
            metrics: {
                requests,
                failed,
                credentialErrors: totals.credentials,
                moderated: totals.moderated,
                rejected: totals.rejected,
                failureRate:
                    requests > 0
                        ? Math.round((failed / requests) * 1000) / 1000
                        : 0,
            },
            ...(components.length > 0 && { components }),
        }
    },
}

export function aiGatewayErrors(
    id: string,
    options: Pick<AiGatewayErrorsParams, 'gateway'> &
        Partial<AiGatewayErrorsParams> &
        CheckOptions,
) {
    const { gateway, within = '1h', ...check } = options
    return defineCheck(id, 'aiGatewayErrors', { gateway, within }, check)
}

// Inventory: every Worker and AI Gateway in the account is either monitored or ignored

export type CloudflareInventoryParams = {
    /** Workers Sauron deliberately doesn't monitor, with the reason. */
    ignoreWorkers: Record<string, string>
    /** AI Gateways Sauron deliberately doesn't monitor, with the reason. */
    ignoreGateways: Record<string, string>
}

/**
 * What the configuration covers: Workers named by a service's `workers` or by a
 * `workerErrors` check, and gateways named by an `aiGatewayErrors` check.
 */
export function monitoredResources(monitoring: Monitoring) {
    const workers = new Set(
        monitoring.config.services.flatMap(service => service.workers ?? []),
    )
    const gateways = new Set<string>()
    for (const check of monitoring.checks) {
        if (check.kind === 'workerErrors')
            workers.add((check.params as WorkerErrorsParams).script)
        if (check.kind === 'aiGatewayErrors')
            gateways.add((check.params as AiGatewayErrorsParams).gateway)
    }
    return { workers, gateways }
}

/**
 * Lists every Worker and AI Gateway in the Cloudflare account and fails when one is neither
 * monitored nor ignored, so a new service can't go unwatched by being forgotten. Also fails
 * when the configuration names a Worker or gateway the account doesn't have (renamed or
 * deleted). Ignored entries that no longer exist are only mentioned.
 */
export const cloudflareInventoryKind: CheckKind<CloudflareInventoryParams> = {
    integrations: ['cloudflareApi'],
    async run(params, { env, signal, monitoring }) {
        if (!monitoring)
            return {
                status: 'fail',
                message: 'No configuration to compare with',
            }
        const [workers, gateways] = await Promise.all([
            listWorkers(env, signal),
            listAiGateways(env, signal),
        ])
        const monitored = monitoredResources(monitoring)

        const compare = (
            label: string,
            existing: string[],
            known: Set<string>,
            ignored: Record<string, string>,
        ) => {
            const present = new Set(existing)
            return {
                unmonitored: existing
                    .filter(name => !known.has(name) && !(name in ignored))
                    .sort()
                    .map(name => `${label} ${name}`),
                missing: [...known]
                    .filter(name => !present.has(name))
                    .sort()
                    .map(name => `${label} ${name}`),
                staleIgnores: Object.keys(ignored)
                    .filter(name => !present.has(name))
                    .sort()
                    .map(name => `${label} ${name}`),
            }
        }
        const results = [
            compare('Worker', workers, monitored.workers, params.ignoreWorkers),
            compare(
                'AI Gateway',
                gateways,
                monitored.gateways,
                params.ignoreGateways,
            ),
        ]
        const unmonitored = results.flatMap(result => result.unmonitored)
        const missing = results.flatMap(result => result.missing)
        const staleIgnores = results.flatMap(result => result.staleIgnores)

        const components: CheckComponent[] = [
            ...unmonitored.map(name => ({
                name,
                status: 'fail' as const,
                message: 'Not monitored and not ignored',
            })),
            ...missing.map(name => ({
                name,
                status: 'fail' as const,
                message: 'Configured, but not in the account',
            })),
        ]
        const stale =
            staleIgnores.length > 0
                ? `; ignored but gone: ${staleIgnores.join(', ')}`
                : ''
        const metrics = {
            workers: workers.length,
            gateways: gateways.length,
            unmonitored: unmonitored.length,
            missing: missing.length,
        }

        if (components.length === 0) {
            return {
                status: 'pass',
                message: `All ${plural(workers.length, 'Worker')} and ${plural(gateways.length, 'AI Gateway')} are monitored or ignored${stale}`,
                metrics,
            }
        }
        const parts = [
            unmonitored.length > 0 &&
                `Not monitored: ${unmonitored.join(', ')}`,
            missing.length > 0 && `not in the account: ${missing.join(', ')}`,
        ].filter(Boolean)
        const message = parts.join('; ')
        return {
            status: 'fail',
            message: `${message.charAt(0).toUpperCase()}${message.slice(1)}${stale}`,
            metrics,
            components,
        }
    },
}

export function cloudflareInventory(
    id: string,
    options: Partial<CloudflareInventoryParams> & CheckOptions,
) {
    const { ignoreWorkers = {}, ignoreGateways = {}, ...check } = options
    return defineCheck(
        id,
        'cloudflareInventory',
        { ignoreWorkers, ignoreGateways },
        check,
    )
}
