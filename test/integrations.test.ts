import { describe, expect, it } from 'vitest'
import { INTEGRATION_SECRETS } from '../cloudflare.config.ts'
import { deployment } from '../sauron.cloudflare.ts'
import { monitoring } from '../sauron.config.ts'
import {
    INTEGRATIONS,
    requiredIntegrations,
    secret,
} from '../src/worker/integrations.ts'
import { CHECK_KINDS } from '../src/worker/monitoring/checks/index.ts'

describe('integrations', () => {
    it('declares the same secrets in cloudflare.config.ts as the code expects', () => {
        expect(INTEGRATION_SECRETS).toEqual(INTEGRATIONS)
    })

    it('sauron.cloudflare.ts enables every integration the checks need', () => {
        // Importing sauron.config.ts already validated it (defineMonitoring throws otherwise).
        const enabled: readonly string[] = deployment.integrations
        const missing = requiredIntegrations(
            monitoring.checks,
            CHECK_KINDS,
        ).filter(integration => !enabled.includes(integration))
        expect(missing).toEqual([])
    })

    it('fails a check clearly when a secret is missing', () => {
        expect(
            secret(
                { OPENROUTER_MANAGEMENT_KEY: 'k' },
                'OPENROUTER_MANAGEMENT_KEY',
            ),
        ).toBe('k')
        expect(() => secret({}, 'APPLE_ISSUER_ID')).toThrow(
            "APPLE_ISSUER_ID isn't set (needed by the appStore integration in sauron.cloudflare.ts)",
        )
    })
})
