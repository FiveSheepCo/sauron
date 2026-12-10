import { type CheckOptions, defineCheck } from '../definitions.ts'
import type { CheckKind } from './types.ts'

export type ReachabilityParams = {
    /** Public URL of the service. */
    url: string
    method?: 'GET' | 'HEAD'
    /**
     * Status code(s) that count as reachable. For a service whose every route requires
     * authentication, this is the status it returns without credentials (for example 401).
     */
    expectStatus: number | number[]
    /** Extra request headers, such as the app an API answers for. */
    headers?: Record<string, string>
    /** The response's Content-Type must start with this, such as `application/json`. */
    expectContentType?: string
    /** The response body must contain this text, such as a field every valid answer has. */
    expectBodyIncludes?: string
}

/**
 * Makes a plain, unauthenticated request to a service's public domain and checks that the
 * expected status comes back. Covers DNS, TLS and routing, and needs no code in the service.
 */
export const reachabilityKind: CheckKind<ReachabilityParams> = {
    async run(params, { signal }) {
        const expected = Array.isArray(params.expectStatus)
            ? params.expectStatus
            : [params.expectStatus]
        const started = Date.now()

        let response: Response
        try {
            response = await fetch(params.url, {
                method: params.method ?? 'GET',
                redirect: 'manual',
                signal,
                headers: {
                    ...params.headers,
                    'User-Agent': 'Sauron (monitoring)',
                },
            })
        } catch (error) {
            return {
                status: 'fail',
                message: `Request failed: ${describeError(error)}`,
            }
        }

        const latencyMs = Date.now() - started
        let body = ''
        if (params.expectBodyIncludes)
            body = await response.text().catch(() => '')
        else await response.body?.cancel()

        if (expected.includes(response.status)) {
            const contentType = response.headers.get('Content-Type') ?? ''
            if (
                params.expectContentType &&
                !contentType.startsWith(params.expectContentType)
            ) {
                return {
                    status: 'fail',
                    message: `Expected ${params.expectContentType}, got ${contentType.split(';')[0] || 'no content type'}`,
                    latencyMs,
                    metrics: { latencyMs },
                }
            }
            if (
                params.expectBodyIncludes &&
                !body.includes(params.expectBodyIncludes)
            ) {
                return {
                    status: 'fail',
                    message: `HTTP ${response.status}, but the response doesn't contain ${params.expectBodyIncludes}`,
                    latencyMs,
                    metrics: { latencyMs },
                }
            }
            return {
                status: 'pass',
                message: `HTTP ${response.status}`,
                latencyMs,
                metrics: { latencyMs },
            }
        }
        return {
            status: 'fail',
            message: `Expected HTTP ${expected.join(' or ')}, got ${response.status}`,
            latencyMs,
            metrics: { latencyMs },
        }
    },
}

function describeError(error: unknown) {
    if (error instanceof Error) {
        return error.name === 'TimeoutError' || error.name === 'AbortError'
            ? 'timed out'
            : error.message
    }
    return 'unknown error'
}

/** Defines a reachability check. */
export function reachability(
    id: string,
    options: ReachabilityParams & CheckOptions,
) {
    const {
        url,
        method,
        expectStatus,
        headers,
        expectContentType,
        expectBodyIncludes,
        ...check
    } = options
    return defineCheck(
        id,
        'reachability',
        {
            url,
            method,
            expectStatus,
            ...(headers && { headers }),
            ...(expectContentType && { expectContentType }),
            ...(expectBodyIncludes && { expectBodyIncludes }),
        },
        check,
    )
}
