import { afterEach, describe, expect, it, vi } from 'vitest'
import { emailSendingKind } from '../src/worker/monitoring/checks/email.ts'

const NOW = Date.UTC(2026, 11, 11, 12, 0)
const env = {
    CLOUDFLARE_ACCOUNT_ID: 'account',
    CLOUDFLARE_API_TOKEN: 'secret-token',
} as unknown as Env
const context = { env, signal: new AbortController().signal, now: NOW }

function stubGraphql(data: Record<string, unknown>) {
    const bodies: { query: string; variables: Record<string, unknown> }[] = []
    vi.stubGlobal('fetch', (_url: string, init: RequestInit = {}) => {
        bodies.push(JSON.parse(String(init.body)))
        return Promise.resolve(new Response(JSON.stringify({ data })))
    })
    return bodies
}

const sending = (
    count: number,
    status: string,
    errorCause = '',
    errorAttribution = '',
) => ({ count, dimensions: { status, errorCause, errorAttribution } })

afterEach(() => {
    vi.unstubAllGlobals()
})

describe('email sending', () => {
    it('counts final outcomes and complaints for the domain', async () => {
        const bodies = stubGraphql({
            viewer: {
                accounts: [
                    {
                        sending: [
                            sending(
                                3,
                                'deliveryFailed',
                                'routing_unknown_address',
                                'customer',
                            ),
                            sending(5, 'delivered'),
                            sending(
                                2,
                                'rejected',
                                'suppressed',
                                'non_customer',
                            ),
                        ],
                        complaints: [{ count: 1 }],
                    },
                ],
            },
        })
        const outcome = await emailSendingKind.run(
            { domain: 'mail.example.com', within: '1d' },
            context,
        )
        expect(outcome).toEqual({
            status: 'pass',
            message:
                '5 of 10 messages delivered over the last day; 1 spam complaint',
            metrics: {
                sent: 10,
                delivered: 5,
                failed: 5,
                senderErrors: 3,
                complaints: 1,
                failureRate: 0.5,
            },
            components: [
                {
                    name: 'deliveryFailed: routing_unknown_address ×3',
                    status: 'fail',
                },
                { name: 'rejected: suppressed ×2', status: 'fail' },
            ],
        })
        // Only final events, and never the recipients.
        expect(bodies[0]?.query).toContain('isLastEvent: 1')
        expect(bodies[0]?.query).not.toContain('envelopeTo')
        expect(bodies[0]?.variables.domain).toBe('mail.example.com')
    })

    it('reads a quiet window as passing', async () => {
        stubGraphql({
            viewer: { accounts: [{ sending: [], complaints: [] }] },
        })
        const outcome = await emailSendingKind.run(
            { domain: 'mail.example.com', within: '1h' },
            context,
        )
        expect(outcome).toEqual({
            status: 'pass',
            message: 'No mail sent over the last hour',
            metrics: {
                sent: 0,
                delivered: 0,
                failed: 0,
                senderErrors: 0,
                complaints: 0,
                failureRate: 0,
            },
        })
    })
})
