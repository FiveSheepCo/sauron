import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ServiceBindingName } from '../src/worker/monitoring/checks/health.ts'
import {
    type ModelAliasReport,
    modelAliasesKind,
    type OpenRouterEndpoint,
    standardRoutingEndpoints,
} from '../src/worker/monitoring/checks/models.ts'

const NOW = Date.UTC(2026, 10, 11, 12)

const ALIASES: ModelAliasReport['aliases'] = [
    { alias: '~example/light', model: 'openai/gpt-6-luna' },
    { alias: '~example/standard', model: 'openai/gpt-6.1-terra' },
    { alias: '~example/heavy', model: 'openai/gpt-6.1-terra' },
    { alias: '~example/image', model: 'google/gemini-3.1-flash-image' },
]

function context(models?: () => Promise<ModelAliasReport>) {
    return {
        env: {
            ASSISTANT_HEALTH: {
                models: models ?? (() => Promise.resolve({ aliases: ALIASES })),
            },
        } as unknown as Env,
        signal: new AbortController().signal,
        now: NOW,
    }
}

const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    })

/** OpenRouter's public API with the given models (id → retirement date) and providers. */
function stubOpenRouter(
    models: Record<string, string | null>,
    providers: Record<string, number> = {},
) {
    const paths: string[] = []
    vi.stubGlobal('fetch', (url: string) => {
        const path = url.replace('https://openrouter.ai/api/v1', '')
        paths.push(path)
        if (path === '/models')
            return Promise.resolve(
                json({
                    data: Object.entries(models).map(([id, date]) => ({
                        id,
                        expiration_date: date,
                    })),
                }),
            )
        const id = path.replace(/^\/models\//, '').replace(/\/endpoints$/, '')
        if (!(id in models)) return Promise.resolve(json({ error: {} }, 404))
        return Promise.resolve(
            json({
                data: {
                    endpoints: Array.from(
                        { length: providers[id] ?? 2 },
                        // One provider without enough traffic for a figure.
                        (_, i) => ({
                            tag: `provider-${i}`,
                            uptime_last_1d: i === 0 ? null : 99.56,
                        }),
                    ),
                },
            }),
        )
    })
    return paths
}

afterEach(() => {
    vi.unstubAllGlobals()
})

const params = { binding: 'ASSISTANT_HEALTH' as ServiceBindingName }

describe('model aliases', () => {
    it('passes when every model is listed and served', async () => {
        const paths = stubOpenRouter({
            'openai/gpt-6-luna': null,
            'openai/gpt-6.1-terra': null,
            'google/gemini-3.1-flash-image': null,
        })
        const outcome = await modelAliasesKind.run(params, context())
        expect(outcome).toMatchObject({
            status: 'pass',
            message: 'All 3 models are available on OpenRouter',
            metrics: { models: 3, unavailable: 0, retiring: 0 },
        })
        const up = (model: string) => `${model} · 2 providers · 99.5% up (24 h)`
        expect(outcome.components).toEqual([
            {
                name: '~example/light',
                status: 'pass',
                detail: up('openai/gpt-6-luna'),
            },
            {
                name: '~example/standard',
                status: 'pass',
                detail: up('openai/gpt-6.1-terra'),
            },
            {
                name: '~example/heavy',
                status: 'pass',
                detail: up('openai/gpt-6.1-terra'),
            },
            {
                name: '~example/image',
                status: 'pass',
                detail: up('google/gemini-3.1-flash-image'),
            },
        ])
        // A model behind two aliases is looked up once.
        expect(paths.filter(p => p.endsWith('/endpoints'))).toHaveLength(3)
    })

    it('fails when a model is gone or nobody serves it', async () => {
        stubOpenRouter(
            {
                'openai/gpt-6.1-terra': null,
                'google/gemini-3.1-flash-image': null,
            },
            { 'google/gemini-3.1-flash-image': 0 },
        )
        const outcome = await modelAliasesKind.run(params, context())
        expect(outcome).toMatchObject({
            status: 'fail',
            message:
                'openai/gpt-6-luna (~example/light): Not on OpenRouter anymore; google/gemini-3.1-flash-image (~example/image): No provider serves it',
            metrics: { unavailable: 2 },
        })
    })

    it('warns about an announced retirement while the model still works', async () => {
        stubOpenRouter({
            'openai/gpt-6-luna': null,
            'openai/gpt-6.1-terra': '2026-12-01',
            'google/gemini-3.1-flash-image': null,
        })
        const outcome = await modelAliasesKind.run(params, context())
        expect(outcome).toMatchObject({
            status: 'pass',
            message:
                'All 3 models are available on OpenRouter, but openai/gpt-6.1-terra (~example/standard, ~example/heavy) retires on 2026-12-01',
            metrics: { retiring: 1, daysToRetirement: 20 },
        })
        expect(
            outcome.components?.find(c => c.name === '~example/heavy'),
        ).toMatchObject({
            status: 'fail',
            message: 'openai/gpt-6.1-terra retires on 2026-12-01',
        })
    })

    it('reports when the aliases or OpenRouter can’t be read', async () => {
        stubOpenRouter({})
        const old = await modelAliasesKind.run(
            params,
            context(() =>
                Promise.reject(
                    new Error('The RPC receiver does not implement "models"'),
                ),
            ),
        )
        expect(old).toMatchObject({
            status: 'fail',
            metrics: { unreadable: 1 },
        })
        expect(old.message).toContain('is the Health entrypoint up to date?')

        vi.useFakeTimers({ toFake: ['setTimeout'] })
        try {
            vi.stubGlobal('fetch', () =>
                Promise.resolve(json({ error: {} }, 503)),
            )
            const run = modelAliasesKind.run(params, context())
            await vi.runAllTimersAsync()
            expect(await run).toMatchObject({
                status: 'fail',
                message: 'OpenRouter /models failed with HTTP 503',
                metrics: { unreadable: 1 },
            })
        } finally {
            vi.useRealTimers()
        }
    })
})

describe('standard routing', () => {
    const endpoint = (
        tag: string,
        prompt: number,
        tier: string | null = null,
    ): OpenRouterEndpoint => ({
        tag,
        service_tier: tier,
        pricing: { prompt: String(prompt), completion: String(prompt * 5) },
    })

    it('leaves out opt-in tiers and regions with a premium, as for GPT-6 Luna', () => {
        // GPT-6 Luna's endpoints on 2026-11-11: OpenRouter's page lists the first three
        // under standard routing and the rest as "not used in standard routing".
        const luna = [
            endpoint('amazon-bedrock/global', 0.1),
            endpoint('openai', 0.1),
            endpoint('azure', 0.1),
            endpoint('openai/flex', 0.05, 'flex'),
            endpoint('azure/us', 0.11),
            endpoint('azure/eu', 0.11),
            endpoint('amazon-bedrock/us-east-1', 0.11),
            endpoint('openai/fast', 0.2, 'priority'),
        ]
        expect(standardRoutingEndpoints(luna, false).map(e => e.tag)).toEqual([
            'amazon-bedrock/global',
            'openai',
            'azure',
        ])
    })

    it('keeps quantized variants, priority for open weights, and regions without a premium', () => {
        const glm = [
            endpoint('novita/fp8', 0.084),
            endpoint('parasail/fast', 0.1875, 'priority'),
            endpoint('inference-net/fp4', 0.108),
            endpoint('inference-net/us', 0.108),
            endpoint('wafer/nvfp4', 0.065),
            endpoint('wafer/us', 0.07),
        ]
        expect(standardRoutingEndpoints(glm, true).map(e => e.tag)).toEqual([
            'novita/fp8',
            'parasail/fast',
            'inference-net/fp4',
            'inference-net/us',
            'wafer/nvfp4',
        ])
    })
})
