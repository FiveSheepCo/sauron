import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    emailRoutingKind,
    emailSendingKind,
    emailSendingQuotaKind,
} from '../src/worker/monitoring/checks/email.ts'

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

describe('email routing', () => {
    const routing = (
        count: number,
        action: string,
        status: string,
        isSpam = 0,
    ) => ({ count, dimensions: { action, status, isSpam } })

    it('counts mail a Worker finished, or that was forwarded, as handled', async () => {
        const bodies = stubGraphql({
            viewer: {
                zones: [
                    {
                        emailRoutingAdaptiveGroups: [
                            routing(20, 'worker', 'dropped'),
                            routing(5, 'forward', 'delivered'),
                            routing(2, 'drop', 'dropped'),
                            routing(12, 'worker', 'deliveryFailed'),
                            routing(4, 'worker', 'deliveryFailed', 1),
                        ],
                    },
                ],
            },
        })
        const outcome = await emailRoutingKind.run(
            { zoneId: 'zone-1', within: '1h' },
            context,
        )
        expect(outcome).toEqual({
            status: 'pass',
            message:
                '25 of 43 messages handled over the last hour; 4 marked as spam',
            metrics: { received: 43, handled: 25, failed: 18, spam: 4 },
            components: [
                { name: 'drop: dropped ×2', status: 'fail' },
                { name: 'worker: deliveryFailed ×16', status: 'fail' },
            ],
        })
        expect(bodies[0]?.variables.zone).toBe('zone-1')
        // Every event counts, and senders, recipients and subjects are never queried.
        expect(bodies[0]?.query).not.toContain('isLastEvent')
        expect(bodies[0]?.query).toContain(
            'dimensions { action status isSpam }',
        )
    })

    it('fails clearly when the zone is not readable', async () => {
        stubGraphql({ viewer: { zones: [] } })
        await expect(
            emailRoutingKind.run({ zoneId: 'zone-1', within: '1h' }, context),
        ).rejects.toThrow('Cloudflare analytics returned no zone')
    })
})

describe('email sending quota', () => {
    function stubLimits(result: unknown, status = 200) {
        const urls: string[] = []
        vi.stubGlobal('fetch', (url: string) => {
            urls.push(url)
            return Promise.resolve(
                new Response(
                    JSON.stringify({ success: status === 200, result }),
                    {
                        status,
                    },
                ),
            )
        })
        return urls
    }

    it('reports what was sent against the daily quota', async () => {
        const urls = stubLimits({
            quota: { value: 200, unit: 'day' },
            usage: { sent: 150, over_quota: false, resets_at: null },
            recipient_mode: 'arbitrary',
        })
        await expect(emailSendingQuotaKind.run({}, context)).resolves.toEqual({
            status: 'pass',
            message: '150 of 200 emails sent today',
            metrics: {
                quota: 200,
                sent: 150,
                usedShare: 0.75,
                overQuota: 0,
                verifiedOnly: 0,
            },
        })
        expect(urls).toEqual([
            'https://api.cloudflare.com/client/v4/accounts/account/email/sending/limits',
        ])
    })

    it('says when the quota is used up, and when only verified addresses are allowed', async () => {
        stubLimits({
            quota: { value: 100, unit: 'hour' },
            usage: { sent: 100, over_quota: true, resets_at: null },
            recipient_mode: 'verified_only',
        })
        const outcome = await emailSendingQuotaKind.run({}, context)
        expect(outcome.message).toBe(
            'Quota used up: 100 of 100 emails sent this hour; only to verified addresses',
        )
        expect(outcome.metrics).toMatchObject({ overQuota: 1, verifiedOnly: 1 })
    })

    it('passes without quota metrics while no quota is known', async () => {
        stubLimits({ quota: null, usage: null, recipient_mode: 'arbitrary' })
        await expect(emailSendingQuotaKind.run({}, context)).resolves.toEqual({
            status: 'pass',
            message: 'No sending quota known yet',
            metrics: { verifiedOnly: 0 },
        })
    })

    it('fails when the limits cannot be read', async () => {
        stubLimits(null, 403)
        await expect(emailSendingQuotaKind.run({}, context)).rejects.toThrow(
            'Reading the Email Sending limits failed with HTTP 403',
        )
    })
})
