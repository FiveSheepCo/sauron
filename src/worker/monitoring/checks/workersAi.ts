import { graphql } from '../cloudflare.ts'
import { type CheckOptions, defineCheck } from '../definitions.ts'
import { type Duration, durationMs } from '../duration.ts'
import { lastWindow, plural } from './cloudflare.ts'
import type { CheckComponent, CheckKind } from './types.ts'

export type WorkersAiUsageParams = {
    /**
     * Window the usage covers, ending five minutes before the run. Without it, the current
     * UTC day so far: Workers AI's daily free allocation of neurons resets at 00:00 UTC.
     */
    within?: Duration
    /** Only these models (such as `@cf/meta/llama-3.1-8b-instruct`); all when left out. */
    models?: string[]
}

/** Analytics arrive with a few minutes' delay. */
const ANALYTICS_DELAY_MS = 5 * 60_000

/**
 * Workers AI usage across the account from GraphQL's `aiInferenceAdaptiveGroups`, per model.
 * Neurons are what Workers AI bills (beyond a daily free allocation on Workers Paid; the Free
 * plan stops serving once it's used up), so a runaway caller shows here first. The check
 * fails only when the usage can't be read; rules on its metrics raise the alerts:
 * - `neurons`: neurons used in the window
 * - `requests`: inference requests in the window
 * - `errors`: requests that ended with an error code
 *
 * Each model is a chip with its requests and neurons; a model with errors fails its chip.
 */
export const workersAiUsageKind: CheckKind<WorkersAiUsageParams> = {
    integrations: ['cloudflareApi'],
    async run(params, { env, signal, now }) {
        const to = now - ANALYTICS_DELAY_MS
        const from = params.within
            ? to - durationMs(params.within)
            : // The start of the UTC day the window ends in.
              to - (to % 86_400_000)
        const account = await graphql<{
            aiInferenceAdaptiveGroups: {
                count: number
                sum: { totalNeurons: number }
                dimensions: { modelId: string; errorCode: number }
            }[]
        }>(
            env,
            `query ($account: String!, $filter: AccountAiInferenceAdaptiveGroupsFilter_InputObject!) {
                viewer { accounts(filter: { accountTag: $account }) {
                    aiInferenceAdaptiveGroups(limit: 1000, filter: $filter) {
                        count sum { totalNeurons } dimensions { modelId errorCode }
                    }
                } }
            }`,
            {
                filter: {
                    datetime_geq: new Date(from).toISOString(),
                    datetime_lt: new Date(to).toISOString(),
                    ...(params.models ? { modelId_in: params.models } : {}),
                },
            },
            signal,
        )

        const models = new Map<
            string,
            { requests: number; neurons: number; errors: number }
        >()
        for (const row of account.aiInferenceAdaptiveGroups) {
            const model = models.get(row.dimensions.modelId) ?? {
                requests: 0,
                neurons: 0,
                errors: 0,
            }
            model.requests += row.count
            model.neurons += row.sum.totalNeurons
            if (row.dimensions.errorCode !== 0) model.errors += row.count
            models.set(row.dimensions.modelId, model)
        }
        const totals = [...models.values()].reduce(
            (sum, model) => ({
                requests: sum.requests + model.requests,
                neurons: sum.neurons + model.neurons,
                errors: sum.errors + model.errors,
            }),
            { requests: 0, neurons: 0, errors: 0 },
        )
        const neurons = Math.round(totals.neurons)

        const components: CheckComponent[] = [...models]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([model, usage]) => ({
                name: model,
                status: usage.errors > 0 ? 'fail' : 'pass',
                detail: `${plural(usage.requests, 'request')}, ${Math.round(usage.neurons).toLocaleString('en')} neurons`,
                ...(usage.errors > 0 && {
                    message: `${plural(usage.errors, 'request')} failed`,
                }),
            }))
        const over = params.within ? lastWindow(params.within) : 'today (UTC)'
        return {
            status: 'pass',
            message:
                totals.requests === 0
                    ? `No requests ${params.within ? 'over ' : ''}${over}`
                    : `${neurons.toLocaleString('en')} neurons in ${plural(totals.requests, 'request')} ${params.within ? 'over ' : ''}${over}${totals.errors > 0 ? `, ${totals.errors} failed` : ''}`,
            metrics: {
                neurons,
                requests: totals.requests,
                errors: totals.errors,
            },
            ...(components.length > 0 && { components }),
        }
    },
}

export function workersAiUsage(
    id: string,
    options: WorkersAiUsageParams & CheckOptions,
) {
    const { within, models, ...check } = options
    return defineCheck(
        id,
        'workersAiUsage',
        { ...(within ? { within } : {}), ...(models ? { models } : {}) },
        check,
    )
}
