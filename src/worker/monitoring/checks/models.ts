import { type CheckOptions, defineCheck } from '../definitions.ts'
import type { ServiceBindingName } from './health.ts'
import type { CheckComponent, CheckKind } from './types.ts'

const OPENROUTER = 'https://openrouter.ai/api/v1'
const DAY = 86_400_000

/**
 * What a service's `Health.models()` returns: the model behind each of its stable aliases
 * (such as `~example/light`), which it can remap at any time.
 */
export type ModelAliasReport = { aliases: { alias: string; model: string }[] }

type ModelsEntrypoint = { models(): Promise<ModelAliasReport> }

/** The parts of OpenRouter's public model list this check reads. */
type OpenRouterModel = {
    id: string
    /** Set once OpenRouter announces the model's retirement, as YYYY-MM-DD. */
    expiration_date?: string | null
    /** Set for open-weight models. */
    hugging_face_id?: string | null
}

/** One provider endpoint of a model, from `/models/<id>/endpoints`. */
export type OpenRouterEndpoint = {
    /** `provider`, or `provider/variant`, such as `azure/eu`, `openai/flex`, `novita/fp8`. */
    tag: string
    /** `flex`, `priority`, …; null for the standard tier. */
    service_tier?: string | null
    pricing?: { prompt?: string; completion?: string }
    uptime_last_1d?: number | null
}

/** Tag variants that name a region (`us`, `eu`, `us-east-1`); `global` is not one. */
const REGION = /^(us|eu|uk|ca|jp|au|in|sg|[a-z]{2}(-[a-z]+)+-\d+)$/

const price = (endpoint: OpenRouterEndpoint) =>
    Number(endpoint.pricing?.prompt ?? 0) +
    Number(endpoint.pricing?.completion ?? 0)

/**
 * The endpoints OpenRouter routes a plain request to (no service tier or region asked for,
 * on the global domain), following its routing docs:
 * - flex endpoints are used only when asked for, and so are priority endpoints of
 *   closed-weight models (priority endpoints of open-weight models take part);
 * - a regional endpoint with a premium over the same provider's other endpoints is skipped.
 */
export function standardRoutingEndpoints(
    endpoints: OpenRouterEndpoint[],
    openWeights: boolean,
) {
    const tiered = endpoints.filter(endpoint => {
        const tier = endpoint.service_tier
        if (!tier || tier === 'standard') return true
        return tier === 'priority' && openWeights
    })
    const isRegional = (endpoint: OpenRouterEndpoint) =>
        endpoint.tag
            .split('/')
            .slice(1)
            .some(part => REGION.test(part))
    return tiered.filter(endpoint => {
        if (!isRegional(endpoint)) return true
        const provider = endpoint.tag.split('/')[0]
        const others = tiered.filter(
            other => other.tag.split('/')[0] === provider && !isRegional(other),
        )
        return !others.some(other => price(other) < price(endpoint))
    })
}

export type ModelAliasesParams = {
    /** The service binding to the service's `Health` entrypoint. */
    binding: ServiceBindingName
}

/** OpenRouter's public API (no key), retried once when it fails on its side. */
async function openRouterPublic<T>(path: string, signal: AbortSignal) {
    for (let attempt = 0; ; attempt++) {
        const res = await fetch(`${OPENROUTER}${path}`, { signal })
        if (res.ok)
            return { found: true as const, body: (await res.json()) as T }
        if (res.status === 404) return { found: false as const }
        if (attempt === 0 && (res.status >= 500 || res.status === 429)) {
            await res.body?.cancel()
            await new Promise(resolve => setTimeout(resolve, 1_000))
            continue
        }
        throw new Error(`OpenRouter ${path} failed with HTTP ${res.status}`)
    }
}

function unreadable(message: string) {
    return {
        status: 'fail' as const,
        message,
        metrics: { unreadable: 1 },
    }
}

/**
 * Checks that every model behind a service's aliases is still on OpenRouter: listed in its
 * model list, served by at least one provider, and without an announced retirement date.
 * The aliases come from the service itself, so remapping one needs no change here.
 *
 * Metrics: `unavailable` (models gone or without a provider), `retiring` (models with a
 * retirement date), `daysToRetirement` (the soonest), and `unreadable` (1 when the aliases or
 * OpenRouter couldn't be read).
 */
export const modelAliasesKind: CheckKind<ModelAliasesParams> = {
    async run({ binding }, { env, signal, now }) {
        const target = env[binding] as unknown as ModelsEntrypoint | undefined
        if (!target) return unreadable(`Service binding ${binding} is missing`)

        let aliases: ModelAliasReport['aliases']
        try {
            aliases = (await target.models()).aliases
        } catch (error) {
            return unreadable(
                `Couldn't read the model aliases (is the Health entrypoint up to date?): ${error instanceof Error ? error.message : String(error)}`,
            )
        }
        if (aliases.length === 0) return unreadable('No model aliases reported')

        let listed: Map<string, OpenRouterModel>
        try {
            const list = await openRouterPublic<{ data: OpenRouterModel[] }>(
                '/models',
                signal,
            )
            if (!list.found) throw new Error('OpenRouter /models not found')
            listed = new Map(list.body.data.map(model => [model.id, model]))
        } catch (error) {
            return unreadable(
                error instanceof Error ? error.message : String(error),
            )
        }

        const models = [...new Set(aliases.map(entry => entry.model))]
        const findings = new Map<
            string,
            {
                problem?: string
                retiresOn?: string
                /** Endpoints in standard routing. */
                providers?: number
                /** Best standard-routing endpoint's share of successful requests over the last day, in %. */
                uptime?: number
            }
        >()
        try {
            await Promise.all(
                models.map(async model => {
                    const entry = listed.get(model)
                    if (!entry) {
                        findings.set(model, {
                            problem: 'Not on OpenRouter anymore',
                        })
                        return
                    }
                    const endpoints = await openRouterPublic<{
                        data: { endpoints: OpenRouterEndpoint[] }
                    }>(`/models/${model}/endpoints`, signal)
                    const list = endpoints.found
                        ? endpoints.body.data.endpoints
                        : []
                    const routed = standardRoutingEndpoints(
                        list,
                        Boolean(entry.hugging_face_id),
                    )
                    const providers = routed.length
                    // OpenRouter falls back between providers, so the best one is what we get.
                    const uptimes = routed
                        .map(endpoint => endpoint.uptime_last_1d)
                        .filter(
                            (value): value is number =>
                                typeof value === 'number',
                        )
                    findings.set(model, {
                        providers,
                        ...(uptimes.length > 0 && {
                            uptime: Math.max(...uptimes),
                        }),
                        ...(providers === 0 && {
                            problem:
                                list.length === 0
                                    ? 'No provider serves it'
                                    : 'Only served in tiers or regions it has to be asked for',
                        }),
                        ...(entry.expiration_date && {
                            retiresOn: entry.expiration_date,
                        }),
                    })
                }),
            )
        } catch (error) {
            return unreadable(
                error instanceof Error ? error.message : String(error),
            )
        }

        const components: CheckComponent[] = aliases.map(({ alias, model }) => {
            const finding = findings.get(model) ?? {}
            const name = alias
            const routed = finding.providers ?? 0
            const providers = `${routed} ${routed === 1 ? 'provider' : 'providers'}`
            const uptime =
                finding.uptime !== undefined
                    ? ` · ${Math.floor(finding.uptime * 10) / 10}% up (24 h)`
                    : ''
            const detail = `${model} · ${providers}${uptime}`
            if (finding.problem)
                return {
                    name,
                    status: 'fail',
                    message: `${model}: ${finding.problem}`,
                }
            if (finding.retiresOn)
                return {
                    name,
                    status: 'fail',
                    message: `${model} retires on ${finding.retiresOn}`,
                    detail,
                }
            return { name, status: 'pass', detail }
        })

        const unavailable = models.filter(m => findings.get(m)?.problem)
        const retiring = models.filter(
            m => !findings.get(m)?.problem && findings.get(m)?.retiresOn,
        )
        const soonest = retiring
            .map(m => Date.parse(`${findings.get(m)?.retiresOn}T00:00:00Z`))
            .filter(Number.isFinite)
            .sort((a, b) => a - b)[0]
        const metrics: Record<string, number> = {
            models: models.length,
            unavailable: unavailable.length,
            retiring: retiring.length,
            ...(soonest !== undefined && {
                daysToRetirement: Math.max(0, Math.ceil((soonest - now) / DAY)),
            }),
        }
        const aliasesOf = (model: string) =>
            aliases
                .filter(entry => entry.model === model)
                .map(entry => entry.alias)
                .join(', ')

        if (unavailable.length > 0) {
            return {
                status: 'fail',
                message: unavailable
                    .map(
                        m =>
                            `${m} (${aliasesOf(m)}): ${findings.get(m)?.problem}`,
                    )
                    .join('; '),
                metrics,
                components,
            }
        }
        const total = `All ${models.length} ${models.length === 1 ? 'model is' : 'models are'} available on OpenRouter`
        return {
            status: 'pass',
            message:
                retiring.length > 0
                    ? `${total}, but ${retiring
                          .map(
                              m =>
                                  `${m} (${aliasesOf(m)}) retires on ${findings.get(m)?.retiresOn}`,
                          )
                          .join('; ')}`
                    : total,
            metrics,
            components,
        }
    },
}

/** Defines a check of the models behind a service's aliases (its `Health.models()`). */
export function modelAliases(
    id: string,
    options: ModelAliasesParams & CheckOptions,
) {
    const { binding, ...check } = options
    return defineCheck(id, 'modelAliases', { binding }, check)
}
