/**
 * Example monitoring configuration: one API and a website. An instance replaces this file
 * with a description of its own services (see "Instance configuration" in AGENTS.md).
 *
 * Settings cascade: `defaults` apply to every check, a service can override them for its
 * checks, and a check can override them for itself. IDs are stable keys for stored history.
 */
import {
    cloudflareInventory,
    workerErrors,
} from './src/worker/monitoring/checks/cloudflare.ts'
import { reachability } from './src/worker/monitoring/checks/reachability.ts'
import { history } from './src/worker/monitoring/checks/rollups.ts'
import {
    consecutiveFailures,
    metric,
} from './src/worker/monitoring/conditions.ts'
import { defineMonitoring } from './src/worker/monitoring/config.ts'
import { email, rule, service } from './src/worker/monitoring/definitions.ts'

export const monitoring = defineMonitoring({
    dashboardUrl: 'https://sauron.example.com',

    // The dashboard's sections, in navigation order; each gets a page at /<id>. Services
    // without an `area` go in the first. Without this list there's one "Services" area.
    areas: [
        {
            id: 'services',
            name: 'Services',
            description: 'Backend services',
        },
        {
            id: 'websites',
            name: 'Websites',
            description: 'Public sites',
            // The status page counts single checks here, not whole services.
            counts: 'checks',
        },
        {
            id: 'providers',
            name: 'Providers',
            description: 'Accounts and data Sauron reads from',
        },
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
            to: ['team@example.com'],
        }),
    ],

    services: [
        service('api', {
            name: 'API',
            description: 'The backend the apps talk to',
            checks: [
                reachability('reachability', {
                    name: 'Public endpoint',
                    url: 'https://api.example.com/',
                    expectStatus: 404,
                    every: '1m',
                }),
                // Needs CLOUDFLARE_API_TOKEN (Account Analytics, Workers Metadata; both read).
                workerErrors('worker-errors', {
                    name: 'Server errors',
                    script: 'my-api',
                    every: '5m',
                    timeout: '30s',
                    rules: [
                        rule(
                            'metrics-unavailable',
                            consecutiveFailures(3),
                            'warning',
                        ),
                        rule(
                            'errors',
                            metric('errors', { above: 2 }),
                            'warning',
                            {
                                title: '3 or more server errors in the last hour',
                            },
                        ),
                    ],
                }),
            ],
        }),
        service('website', {
            name: 'Website',
            area: 'websites',
            checks: [
                reachability('home', {
                    name: 'example.com',
                    url: 'https://example.com/',
                    expectStatus: 200,
                    every: '5m',
                }),
            ],
        }),
        service('sauron', {
            name: 'Sauron',
            description: 'Sauron’s own data',
            area: 'providers',
            workers: ['sauron'],
            checks: [
                // Rolls up yesterday's results and prunes old ones. Keep this check.
                history('history', {
                    name: 'History rollups',
                    every: '1d',
                    timeout: '5m',
                    keepRawDays: 14,
                    keepHourlyDays: 365,
                    rules: [rule('failed', consecutiveFailures(1), 'warning')],
                    resolveAfter: 1,
                }),
            ],
        }),
        service('cloudflare', {
            name: 'Cloudflare account',
            description: 'Every Worker is monitored or ignored',
            area: 'providers',
            checks: [
                cloudflareInventory('inventory', {
                    name: 'Workers and AI Gateways',
                    every: '1h',
                    timeout: '30s',
                    ignoreWorkers: {},
                    ignoreGateways: {},
                    rules: [
                        rule('unaccounted', consecutiveFailures(1), 'warning'),
                    ],
                    resolveAfter: 1,
                }),
            ],
        }),
    ],
})
