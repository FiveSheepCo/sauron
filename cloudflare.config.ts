import { bindings, defineConfig, triggers } from 'cf/config'
import { deployment } from './sauron.cloudflare.ts'

// The instance's own values (account, domain, Access, database, health bindings) are in
// sauron.cloudflare.ts; this file only says how Sauron is put together.

// One cron trigger per check schedule. These must match SCHEDULES in
// src/worker/monitoring/schedules.ts (test/schedules.test.ts checks that). They aren't
// imported from there because `cf dev` (beta) fails to load source files this config imports.
export const CRON_TRIGGERS = [
    '* * * * *',
    '*/5 * * * *',
    '0 * * * *',
    '15 0 * * *',
]

const cronTriggers = CRON_TRIGGERS.map(schedule =>
    triggers.scheduled({ schedule }),
)

// Manual runs from the dashboard's "Run now" button. One run per invocation, so a long run
// (test notifications, sales backfill) gets the queue consumer's time budget instead of an
// HTTP request's. No retries: a run is never repeated by itself.
const runQueueTrigger = triggers.queue({
    name: deployment.runQueue,
    maxBatchSize: 1,
    maxRetries: 0,
})

/**
 * The secrets each integration needs. Cloudflare treats every declared secret as required, so
 * only the integrations the instance enables in sauron.cloudflare.ts are declared. Must match
 * INTEGRATIONS in src/worker/integrations.ts (test/integrations.test.ts checks that); not
 * imported from there for the same reason as the cron triggers.
 */
export const INTEGRATION_SECRETS = {
    // Cloudflare API token: Account Analytics, Workers Metadata (incl. observability and queues), AI
    // Gateway; all read. Plus Email Sending Read for emailSendingQuota, and zone Analytics on the
    // zones an emailRouting check reads.
    cloudflareApi: ['CLOUDFLARE_API_TOKEN'],
    // Apple: an In-App Purchase key (App Store Server API) and a Sales-role team key (App Store
    // Connect API), both Sauron's own. IDs live next to the keys for simplicity.
    appStore: [
        'APPLE_ISSUER_ID',
        'APPLE_IAP_KEY_ID',
        'APPLE_IAP_PRIVATE_KEY',
        'APPLE_SALES_KEY_ID',
        'APPLE_SALES_PRIVATE_KEY',
        'APPLE_VENDOR_NUMBER',
    ],
    // OpenRouter management key; Sauron only calls its read endpoints.
    openRouter: ['OPENROUTER_MANAGEMENT_KEY'],
} as const

// Read-only credentials (values in .dev.vars locally; uploaded as Worker secrets).
const integrations: readonly (keyof typeof INTEGRATION_SECRETS)[] =
    deployment.integrations
const secrets = Object.fromEntries(
    integrations.flatMap(integration =>
        INTEGRATION_SECRETS[integration].map(name => [name, bindings.secret()]),
    ),
) as Record<string, ReturnType<typeof bindings.secret>>

type HealthChecks = typeof deployment.healthChecks

// Service bindings to each production service's `Health` entrypoint (not its HTTP routes).
// They exist only in production: local dev has no access to these Workers.
const healthBindings = Object.fromEntries(
    Object.entries(
        deployment.healthChecks as Record<string, { worker: string }>,
    ).map(([name, { worker }]) => [
        name,
        bindings.worker({ worker, exportName: 'Health' }),
    ]),
) as { [Name in keyof HealthChecks]: ReturnType<typeof bindings.worker> }

export default defineConfig({
    accountId: deployment.accountId,
    worker: {
        name: deployment.workerName,
        compatibilityDate: '2026-11-01',
        // Reachability checks must take the same public path as real clients, even for
        // services on the same zone.
        compatibilityFlags: ['global_fetch_strictly_public'],
        entrypoint: 'src/worker/index.ts',

        // Served only on the custom domain, which Cloudflare Access protects.
        // workers.dev and preview URLs would bypass Access, so both stay off.
        domains: [deployment.domain],
        workersDev: false,
        previewUrls: false,

        // The React app is served straight from static assets without running
        // the Worker. Only /api/* runs the Worker, which verifies the Access token.
        assets: {
            notFoundHandling: 'single-page-application',
            runWorkerFirst: ['/api/*'],
        },

        triggers: [...cronTriggers, runQueueTrigger] as [
            ...typeof cronTriggers,
            typeof runQueueTrigger,
        ],

        observability: {
            enabled: true,
        },

        env: {
            // Cloudflare Access: configuration, not secrets.
            ACCESS_TEAM_DOMAIN: bindings.text(deployment.access.teamDomain),
            ACCESS_AUD: bindings.text(deployment.access.aud),

            // The account whose Workers and AI Gateways the Cloudflare metrics checks query.
            CLOUDFLARE_ACCOUNT_ID: bindings.text(deployment.accountId),

            // Sauron's own database. Never bind a monitored service's database here.
            DB: bindings.d1(deployment.database),

            // Alert emails, sent through Cloudflare Email Sending. Only Sauron's own sender address.
            EMAIL: bindings.sendEmail({
                allowedSenderAddresses: [...deployment.emailSenders],
            }),

            ...healthBindings,

            // Queue for manual runs (producer side; the consumer is the queue trigger above).
            RUNS: bindings.queue({ name: deployment.runQueue }),

            ...secrets,
        },
    },
})
