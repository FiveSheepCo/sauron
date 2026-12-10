/**
 * Outside services some check kinds need credentials for. An instance enables the ones it
 * uses in `integrations` in `sauron.cloudflare.ts`, and `cloudflare.config.ts` declares only
 * their secrets: Cloudflare treats every declared secret as required, so declaring unused
 * ones would break deploys. Keep this list in sync with `INTEGRATION_SECRETS` in
 * `cloudflare.config.ts` (`test/integrations.test.ts` checks that).
 */
export const INTEGRATIONS = {
    /** Workers and AI Gateway metrics, and the account inventory (read-only API token). */
    cloudflareApi: ['CLOUDFLARE_API_TOKEN'],
    /** App Store Connect and App Store Server APIs (Sauron's own Apple keys). */
    appStore: [
        'APPLE_ISSUER_ID',
        'APPLE_IAP_KEY_ID',
        'APPLE_IAP_PRIVATE_KEY',
        'APPLE_SALES_KEY_ID',
        'APPLE_SALES_PRIVATE_KEY',
        'APPLE_VENDOR_NUMBER',
    ],
    /** OpenRouter's usage, key, and credit endpoints (management key, read calls only). */
    openRouter: ['OPENROUTER_MANAGEMENT_KEY'],
} as const

export type Integration = keyof typeof INTEGRATIONS

export type SecretName = (typeof INTEGRATIONS)[Integration][number]

/**
 * The secrets an integration might provide. They're optional here because the generated
 * `Env` only has the ones the instance declares.
 */
export type Secrets<Name extends SecretName = SecretName> = Partial<
    Record<Name, string>
>

/**
 * A secret's value; throws, failing the check, when the instance doesn't provide it. Takes
 * any `Env`: the generated one only has the secrets the instance declares.
 */
export function secret(env: object, name: SecretName): string {
    const value = (env as Secrets)[name]
    if (!value) {
        const integration = (Object.keys(INTEGRATIONS) as Integration[]).find(
            key => (INTEGRATIONS[key] as readonly string[]).includes(name),
        )
        throw new Error(
            `${name} isn't set (needed by the ${integration} integration in sauron.cloudflare.ts)`,
        )
    }
    return value
}

/** The integrations a monitoring configuration's checks need, each once. */
export function requiredIntegrations(
    checks: { kind: string }[],
    kinds: Record<string, { integrations?: readonly Integration[] }>,
): Integration[] {
    return [
        ...new Set(
            checks.flatMap(check => kinds[check.kind]?.integrations ?? []),
        ),
    ]
}
