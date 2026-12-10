/**
 * A neutral monitoring configuration for the engine, API, and dashboard tests, so they don't
 * depend on the instance's own `sauron.config.ts`. Its shape covers what those tests need:
 * every area, checks in several areas, a titled notice rule, daily and minutely checks.
 */
import { appStoreSalesReports } from '../../src/worker/monitoring/checks/appStore.ts'
import {
    aiGatewayErrors,
    workerErrors,
} from '../../src/worker/monitoring/checks/cloudflare.ts'
import type { ServiceBindingName } from '../../src/worker/monitoring/checks/health.ts'
import { modelAliases } from '../../src/worker/monitoring/checks/models.ts'
import { reachability } from '../../src/worker/monitoring/checks/reachability.ts'
import { history } from '../../src/worker/monitoring/checks/rollups.ts'
import {
    aiSpend,
    openRouterCreditsCheck,
    openRouterUsage,
} from '../../src/worker/monitoring/checks/spend.ts'
import {
    consecutiveFailures,
    metric,
} from '../../src/worker/monitoring/conditions.ts'
import { defineMonitoring } from '../../src/worker/monitoring/config.ts'
import {
    email,
    rule,
    service,
} from '../../src/worker/monitoring/definitions.ts'

export const DASHBOARD_URL = 'https://sauron.example.com'

/** Bindings are only named here; tests that run checks pass their own `env`. */
const ASSISTANT_HEALTH = 'ASSISTANT_HEALTH' as ServiceBindingName

const errorRules = [
    rule('metrics-unavailable', consecutiveFailures(3), 'warning'),
    rule('errors', metric('errors', { above: 2 }), 'warning', {
        title: '3 or more server errors in the last hour',
    }),
]

const spendRules = [
    rule('data-missing', consecutiveFailures(3), 'warning', {
        title: 'Spend or proceeds data is missing',
    }),
    rule(
        'spend-over-half-of-proceeds',
        metric('spendToProceeds', { above: 0.5 }),
        'notice',
        { title: 'AI spend is over half of App Store proceeds (30 days)' },
    ),
]

export const monitoring = defineMonitoring({
    dashboardUrl: DASHBOARD_URL,

    areas: [
        { id: 'services', name: 'Services' },
        { id: 'ai', name: 'AI' },
        { id: 'websites', name: 'Websites', counts: 'checks' },
        { id: 'providers', name: 'Providers' },
    ],

    defaults: {
        rules: [rule('down', consecutiveFailures(3), 'critical')],
        resolveAfter: 3,
        remindEvery: '24h',
        timeout: '10s',
    },

    notify: [
        email({
            from: { email: 'alerts@sauron.example.com', name: 'Sauron' },
            to: ['ada@example.com', 'grace@example.com'],
        }),
    ],

    services: [
        service('billing', {
            name: 'Billing',
            checks: [
                reachability('reachability', {
                    name: 'Public endpoint',
                    url: 'https://billing.example.com/',
                    expectStatus: 404,
                    every: '1m',
                }),
                workerErrors('worker-errors', {
                    name: 'Server errors',
                    script: 'billing',
                    every: '5m',
                    rules: errorRules,
                }),
                workerErrors('notification-errors', {
                    name: 'Notification processing',
                    script: 'billing',
                    urlPrefix: 'https://billing.example.com/notification',
                    every: '5m',
                    rules: [
                        rule(
                            'failing',
                            metric('errors', { above: 0 }),
                            'warning',
                        ),
                        rule(
                            'failing-repeatedly',
                            metric('errors', { above: 2 }),
                            'critical',
                        ),
                    ],
                }),
            ],
        }),
        service('chat', {
            name: 'Chat gateway',
            description: 'AI services for the chat app',
            checks: [
                reachability('reachability', {
                    name: 'Public endpoint',
                    url: 'https://chat.example.com/',
                    expectStatus: 401,
                    every: '1m',
                }),
                workerErrors('worker-errors', {
                    name: 'Server errors',
                    script: 'chat',
                    every: '5m',
                    rules: errorRules,
                }),
                aiGatewayErrors('ai-gateway', {
                    name: 'AI requests',
                    gateway: 'chat',
                    areas: ['services', 'ai'],
                    every: '5m',
                }),
                aiSpend('ai-spend', {
                    name: 'AI spend vs proceeds',
                    keyHashes: ['chat-key'],
                    appBundleIds: ['com.example.chat'],
                    areas: ['ai'],
                    every: '1h',
                    rules: spendRules,
                    resolveAfter: 2,
                }),
            ],
        }),
        service('assistant', {
            name: 'Assistant',
            checks: [
                reachability('reachability', {
                    name: 'Public endpoint',
                    url: 'https://assistant.example.com/',
                    expectStatus: 401,
                    every: '1m',
                }),
                aiGatewayErrors('ai-gateway', {
                    name: 'AI requests',
                    gateway: 'assistant',
                    areas: ['services', 'ai'],
                    every: '5m',
                }),
                modelAliases('models', {
                    name: 'Models',
                    binding: ASSISTANT_HEALTH,
                    areas: ['services', 'ai'],
                    every: '1h',
                }),
                aiSpend('ai-spend', {
                    name: 'AI spend vs proceeds',
                    keyHashes: ['assistant-key'],
                    appBundleIds: ['com.example.notes'],
                    areas: ['ai'],
                    every: '1h',
                    rules: spendRules,
                }),
            ],
        }),
        service('websites', {
            name: 'Websites',
            area: 'websites',
            checks: [
                reachability('home', {
                    name: 'example.com',
                    url: 'https://example.com/',
                    expectStatus: 200,
                    every: '5m',
                }),
                reachability('blog', {
                    name: 'blog.example.com',
                    url: 'https://blog.example.com/',
                    expectStatus: 200,
                    every: '5m',
                }),
            ],
        }),
        service('app-store', {
            name: 'App Store Connect',
            area: 'providers',
            checks: [
                appStoreSalesReports('sales-reports', {
                    name: 'Sales reports',
                    every: '1d',
                }),
            ],
        }),
        service('openrouter', {
            name: 'OpenRouter',
            area: 'providers',
            checks: [
                openRouterUsage('usage-import', {
                    name: 'Usage import',
                    keyHashes: ['chat-key', 'assistant-key'],
                    every: '1d',
                }),
                openRouterCreditsCheck('credits', {
                    name: 'Credits',
                    areas: ['ai'],
                    every: '1h',
                }),
            ],
        }),
        service('sauron', {
            name: 'Sauron',
            area: 'providers',
            checks: [
                history('history', {
                    name: 'History rollups',
                    every: '1d',
                    keepRawDays: 14,
                    keepHourlyDays: 365,
                }),
            ],
        }),
    ],
})
