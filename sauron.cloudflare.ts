/**
 * Example deployment values. An instance replaces them with its own (see "Instance
 * configuration" in AGENTS.md).
 *
 * Keep the file free of imports: `cloudflare.config.ts` imports it, and the Worker reads
 * these values from its bindings instead.
 */
export const deployment = {
    /** Your Cloudflare account ID (dashboard → Workers & Pages → Account details). */
    accountId: '0123456789abcdef0123456789abcdef',

    workerName: 'sauron',

    /**
     * Sauron serves only this custom domain. Put a Cloudflare Access application in front of
     * it: Sauron has no login of its own, and its API rejects requests without a valid
     * Access token.
     */
    domain: 'sauron.example.com',

    /** From your Access application: the team domain and the application's AUD tag. */
    access: {
        teamDomain: 'example.cloudflareaccess.com',
        aud: 'replace-with-your-access-application-aud-tag',
    },

    /** Create it with `cf d1 create sauron`, then apply the migrations in `migrations/`. */
    database: {
        name: 'sauron',
        id: '00000000-0000-0000-0000-000000000000',
    },

    runQueue: 'sauron-runs',

    /**
     * Outside services whose credentials you provide, as secrets (see
     * src/worker/integrations.ts for each one's secrets). Each declared secret is required on
     * deploy, so list only what your checks use:
     * - `cloudflareApi`: Worker and AI Gateway errors, the account inventory, queues, Cron
     *   Trigger runs, D1, Workers AI usage, Email Sending and its quota, Email Routing
     * - `appStore`: App Store notification and sales checks
     * - `openRouter`: OpenRouter usage, credit, and AI spend checks
     */
    integrations: ['cloudflareApi'],

    /** Sender addresses on a domain set up for Cloudflare Email Sending. */
    emailSenders: ['alerts@sauron.example.com'],

    /**
     * Service bindings to monitored Workers that export a `Health` entrypoint, by binding
     * name. Leave it empty if none do; a `healthCheck()` can only name a binding listed here.
     */
    healthChecks: {
        // API_HEALTH: { worker: 'my-api' },
    },
} as const
