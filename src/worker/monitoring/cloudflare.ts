/**
 * Read-only clients for Cloudflare's analytics: the GraphQL Analytics API (AI Gateway
 * requests, queues, D1, Workers AI, email, cron runs), the Workers Observability telemetry
 * query API (Worker invocations), and a few account lists. All use `CLOUDFLARE_API_TOKEN`,
 * which can only read analytics, observability, Workers metadata, and AI Gateway data.
 */

import { secret } from '../integrations.ts'

const API = 'https://api.cloudflare.com/client/v4'

type ApiError = { code?: number; message?: string }

/** A short, safe description of a failed API call (status and error codes, no request data). */
function failure(what: string, status: number, errors?: ApiError[]) {
    const codes = (errors ?? [])
        .map(error => error.code)
        .filter(code => code !== undefined)
    return new Error(
        `${what} failed with HTTP ${status}${codes.length > 0 ? ` (error ${codes.join(', ')})` : ''}`,
    )
}

/** Wait before the one retry of a call Cloudflare failed on its side. */
export const RETRY_DELAY_MS = 1_000

/**
 * `fetch`, retried once after a short wait when Cloudflare answers 5xx or 429 or the request
 * fails on the network. Its analytics APIs fail now and then for a moment (all of a run's
 * Observability queries got HTTP 500 at once on 2026-11-11), and one retry rides that out
 * without letting a real outage hide for long.
 */
async function send(url: string, init: RequestInit, signal?: AbortSignal) {
    const once = () => fetch(url, { ...init, signal: signal ?? null })
    try {
        const res = await once()
        if (res.status < 500 && res.status !== 429) return res
        await res.body?.cancel()
    } catch (error) {
        if (signal?.aborted) throw error
    }
    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, RETRY_DELAY_MS)
        signal?.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(signal.reason)
        })
    })
    return once()
}

/** Runs a GraphQL Analytics query and returns its `viewer`. */
async function graphqlViewer<T>(
    env: Env,
    query: string,
    variables: Record<string, unknown>,
    signal?: AbortSignal,
): Promise<T> {
    const res = await send(
        `${API}/graphql`,
        {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${secret(env, 'CLOUDFLARE_API_TOKEN')}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                query,
                variables: { account: env.CLOUDFLARE_ACCOUNT_ID, ...variables },
            }),
        },
        signal,
    )
    const body = (await res.json().catch(() => ({}))) as {
        data?: { viewer?: T }
        errors?: ApiError[] | null
    }
    // GraphQL errors carry messages about the query, never about the data.
    if (!res.ok || (body.errors && body.errors.length > 0)) {
        const message = body.errors?.[0]?.message
        throw new Error(
            message
                ? `Cloudflare analytics query failed: ${message}`
                : `Cloudflare analytics query failed with HTTP ${res.status}`,
        )
    }
    if (!body.data?.viewer)
        throw new Error('Cloudflare analytics returned no data')
    return body.data.viewer
}

/** Runs a GraphQL Analytics query for Sauron's account and returns `viewer.accounts[0]`. */
export async function graphql<T>(
    env: Env,
    query: string,
    variables: Record<string, unknown>,
    signal?: AbortSignal,
): Promise<T> {
    const viewer = await graphqlViewer<{ accounts?: T[] }>(
        env,
        query,
        variables,
        signal,
    )
    const account = viewer.accounts?.[0]
    if (!account) throw new Error('Cloudflare analytics returned no account')
    return account
}

/**
 * Runs a GraphQL Analytics query for one zone (passed as `$zone`) and returns
 * `viewer.zones[0]`. Needs the token's Analytics Read permission on that zone.
 */
export async function graphqlZone<T>(
    env: Env,
    zone: string,
    query: string,
    variables: Record<string, unknown>,
    signal?: AbortSignal,
): Promise<T> {
    const viewer = await graphqlViewer<{ zones?: T[] }>(
        env,
        query,
        { zone, ...variables },
        signal,
    )
    const result = viewer.zones?.[0]
    if (!result)
        throw new Error(
            'Cloudflare analytics returned no zone (check the zone ID and the token’s zone permissions)',
        )
    return result
}

export type TelemetryFilter =
    | {
          key: string
          operation: 'eq' | 'neq' | 'gte' | 'lte' | 'starts_with'
          type: 'string' | 'number'
          value: string | number
      }
    | {
          kind: 'group'
          filterCombination: 'and' | 'or'
          filters: TelemetryFilter[]
      }

/** Counts Workers Observability events matching `filters` between `from` and `to` (ms). */
export async function countTelemetry(
    env: Env,
    {
        from,
        to,
        filters,
    }: { from: number; to: number; filters: TelemetryFilter[] },
    signal?: AbortSignal,
): Promise<number> {
    const res = await send(
        `${API}/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/observability/telemetry/query`,
        {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${secret(env, 'CLOUDFLARE_API_TOKEN')}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                queryId: 'sauron',
                timeframe: { from, to },
                view: 'calculations',
                parameters: {
                    datasets: ['cloudflare-workers'],
                    filters,
                    calculations: [{ operator: 'count', alias: 'events' }],
                },
            }),
        },
        signal,
    )
    const body = (await res.json().catch(() => ({}))) as {
        success?: boolean
        errors?: ApiError[]
        result?: {
            calculations?: { aggregates?: { count?: number }[] }[]
        }
    }
    if (!res.ok || body.success === false) {
        throw failure('Workers Observability query', res.status, body.errors)
    }
    return body.result?.calculations?.[0]?.aggregates?.[0]?.count ?? 0
}

/** GETs a paginated account-level list from the Cloudflare API and returns every item. */
async function listAll<T>(
    env: Env,
    path: string,
    what: string,
    signal?: AbortSignal,
): Promise<T[]> {
    const items: T[] = []
    for (let page = 1; page <= 20; page++) {
        const separator = path.includes('?') ? '&' : '?'
        const res = await send(
            `${API}/accounts/${env.CLOUDFLARE_ACCOUNT_ID}${path}${separator}page=${page}&per_page=50`,
            {
                headers: {
                    Authorization: `Bearer ${secret(env, 'CLOUDFLARE_API_TOKEN')}`,
                },
            },
            signal,
        )
        const body = (await res.json().catch(() => ({}))) as {
            success?: boolean
            errors?: ApiError[]
            result?: T[]
            result_info?: { total_pages?: number; total_count?: number }
        }
        if (!res.ok || body.success === false)
            throw failure(what, res.status, body.errors)
        items.push(...(body.result ?? []))
        const info = body.result_info
        const done =
            !info ||
            (info.total_pages !== undefined
                ? page >= info.total_pages
                : info.total_count !== undefined
                  ? items.length >= info.total_count
                  : true)
        if (done || (body.result ?? []).length === 0) break
    }
    return items
}

/** Names of every Worker script in the account. */
export async function listWorkers(env: Env, signal?: AbortSignal) {
    const scripts = await listAll<{ id: string }>(
        env,
        '/workers/scripts',
        'Listing Workers',
        signal,
    )
    return scripts.map(script => script.id)
}

/** Names of every AI Gateway in the account. */
export async function listAiGateways(env: Env, signal?: AbortSignal) {
    const gateways = await listAll<{ id: string }>(
        env,
        '/ai-gateway/gateways',
        'Listing AI Gateways',
        signal,
    )
    return gateways.map(gateway => gateway.id)
}

/** Every queue in the account: its ID, name, and how many consumers it has. */
export async function listQueues(env: Env, signal?: AbortSignal) {
    const queues = await listAll<{
        queue_id: string
        queue_name: string
        consumers?: unknown[]
    }>(env, '/queues', 'Listing queues', signal)
    return queues.map(queue => ({
        id: queue.queue_id,
        name: queue.queue_name,
        consumers: queue.consumers?.length ?? 0,
    }))
}

/**
 * A queue's current backlog (`/queues/{id}/metrics`, best effort): unacknowledged messages
 * and when the oldest was written (Unix ms; 0 when unknown or empty).
 */
export async function queueBacklog(
    env: Env,
    queueId: string,
    signal?: AbortSignal,
) {
    const res = await send(
        `${API}/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/queues/${queueId}/metrics`,
        {
            headers: {
                Authorization: `Bearer ${secret(env, 'CLOUDFLARE_API_TOKEN')}`,
            },
        },
        signal,
    )
    const body = (await res.json().catch(() => ({}))) as {
        success?: boolean
        errors?: ApiError[]
        result?: {
            backlog_count?: number
            oldest_message_timestamp_ms?: number
        }
    }
    if (!res.ok || body.success === false)
        throw failure('Reading the queue backlog', res.status, body.errors)
    return {
        messages: body.result?.backlog_count ?? 0,
        oldestWrittenAt: body.result?.oldest_message_timestamp_ms ?? 0,
    }
}

/**
 * The account's Email Sending quota and today's usage (`/email/sending/limits`). Needs the
 * token's Email Sending Read permission. `quota` and `usage` are null while Cloudflare
 * hasn't resolved them.
 */
export async function emailSendingLimits(env: Env, signal?: AbortSignal) {
    const res = await send(
        `${API}/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/email/sending/limits`,
        {
            headers: {
                Authorization: `Bearer ${secret(env, 'CLOUDFLARE_API_TOKEN')}`,
            },
        },
        signal,
    )
    const body = (await res.json().catch(() => ({}))) as {
        success?: boolean
        errors?: ApiError[]
        result?: {
            quota?: { value: number; unit: 'day' | 'hour' } | null
            usage?: {
                sent: number
                over_quota: boolean
                resets_at?: string | null
            } | null
            recipient_mode?: 'arbitrary' | 'verified_only'
        }
    }
    if (!res.ok || body.success === false)
        throw failure(
            'Reading the Email Sending limits',
            res.status,
            body.errors,
        )
    return {
        quota: body.result?.quota ?? null,
        usage: body.result?.usage ?? null,
        recipientMode: body.result?.recipient_mode,
    }
}
