import { emailSendingLimits, graphql, graphqlZone } from '../cloudflare.ts'
import { type CheckOptions, defineCheck } from '../definitions.ts'
import { type Duration, durationMs } from '../duration.ts'
import { lastWindow, plural } from './cloudflare.ts'
import type { CheckComponent, CheckKind, CheckOutcome } from './types.ts'

/** Email analytics arrive with a few minutes' delay. */
const ANALYTICS_DELAY_MS = 5 * 60_000

/** A chip per outcome that isn't a delivery, such as `rejected: suppressed ×5`. */
function outcomeChips(counts: Map<string, number>): CheckComponent[] {
    return [...counts]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([outcome, count]) => ({
            name: `${outcome} ×${count}`,
            status: 'fail',
        }))
}

// Email Sending (Cloudflare Email Service)

export type EmailSendingParams = {
    /** The domain mail is sent from, such as `mail.example.com`. */
    domain: string
    /** Window the counts cover, ending five minutes before the run. */
    within: Duration
}

type SendingRow = {
    count: number
    dimensions: {
        status: string
        errorCause: string
        errorAttribution: string
    }
}

/**
 * Mail sent through Cloudflare Email Sending from one domain, from GraphQL's
 * `emailSendingAdaptiveGroups` (the final event of each message only, so retries don't count
 * twice) and `emailComplaintsAdaptiveGroups`. Recipients are never queried. The check fails
 * only when the counts can't be read; rules on its metrics raise the alerts:
 * - `sent`: messages whose delivery finished in the window
 * - `delivered`, `failed`: of those, delivered, and not (bounced, rejected, suppressed)
 * - `senderErrors`: failures Cloudflare attributes to the sender (`customer`), such as
 *   sending to an address that doesn't exist; the rest are on the receiving side
 * - `complaints`: recipients who marked mail from the domain as spam
 * - `failureRate`: failed ÷ sent (0 without mail)
 *
 * Each kind of failure (status and cause) is a chip.
 */
export const emailSendingKind: CheckKind<EmailSendingParams> = {
    integrations: ['cloudflareApi'],
    async run(params, { env, signal, now }) {
        const to = now - ANALYTICS_DELAY_MS
        const from = to - durationMs(params.within)
        const account = await graphql<{
            sending: SendingRow[]
            complaints: { count: number }[]
        }>(
            env,
            `query ($account: String!, $domain: String!, $from: Time!, $to: Time!) {
                viewer { accounts(filter: { accountTag: $account }) {
                    sending: emailSendingAdaptiveGroups(
                        limit: 1000
                        filter: { sendingDomain: $domain, isLastEvent: 1, datetime_geq: $from, datetime_lt: $to }
                    ) { count dimensions { status errorCause errorAttribution } }
                    complaints: emailComplaintsAdaptiveGroups(
                        limit: 1
                        filter: { sendingDomain: $domain, datetime_geq: $from, datetime_lt: $to }
                    ) { count }
                } }
            }`,
            {
                domain: params.domain,
                from: new Date(from).toISOString(),
                to: new Date(to).toISOString(),
            },
            signal,
        )

        let sent = 0
        let delivered = 0
        let senderErrors = 0
        const failures = new Map<string, number>()
        for (const row of account.sending) {
            const { status, errorCause, errorAttribution } = row.dimensions
            sent += row.count
            if (status === 'delivered') {
                delivered += row.count
                continue
            }
            if (errorAttribution === 'customer') senderErrors += row.count
            const outcome = errorCause ? `${status}: ${errorCause}` : status
            failures.set(outcome, (failures.get(outcome) ?? 0) + row.count)
        }
        const failed = sent - delivered
        const complaints = account.complaints.reduce(
            (sum, row) => sum + row.count,
            0,
        )
        const components = outcomeChips(failures)
        const over = lastWindow(params.within)
        return {
            status: 'pass',
            message: `${sent === 0 ? `No mail sent over ${over}` : `${delivered} of ${plural(sent, 'message')} delivered over ${over}`}${complaints > 0 ? `; ${plural(complaints, 'spam complaint')}` : ''}`,
            metrics: {
                sent,
                delivered,
                failed,
                senderErrors,
                complaints,
                failureRate:
                    sent > 0 ? Math.round((failed / sent) * 1000) / 1000 : 0,
            },
            ...(components.length > 0 && { components }),
        }
    },
}

export function emailSending(
    id: string,
    options: Pick<EmailSendingParams, 'domain'> &
        Partial<EmailSendingParams> &
        CheckOptions,
) {
    const { domain, within = '1h', ...check } = options
    return defineCheck(id, 'emailSending', { domain, within }, check)
}

// Email Routing (incoming mail)

export type EmailRoutingParams = {
    /** The ID of the zone that receives the mail (Email Routing is set up per zone). */
    zoneId: string
    /** Window the counts cover, ending five minutes before the run. */
    within: Duration
}

/**
 * Incoming mail handled by Email Routing in one zone, from GraphQL's zone dataset
 * `emailRoutingAdaptiveGroups`, by the rule's action (`forward`, `worker`, `drop`, …) and
 * the outcome. Every event counts: mail handed to a Worker is reported with
 * `isLastEvent: 0`, so filtering on final events would hide it. Senders, recipients, and
 * subjects are never queried. The check fails only when the counts can't be read; rules on
 * its metrics raise the alerts:
 * - `received`: events in the window
 * - `handled`: forwarded (`delivered`), or finished by a Worker. A Worker that doesn't
 *   forward the message is reported as `dropped` both when it took the mail and when it
 *   rejected it (`setReject`, such as for an unknown address): that's the Worker's own
 *   decision, so it counts as handled here.
 * - `failed`: the rest: the Worker threw or a destination refused (`deliveryFailed`, after
 *   which the sender retries), or a rule without a Worker dropped or rejected the mail
 * - `spam`: events Email Routing marked as spam
 *
 * Each action and outcome that counts as failed is a chip, such as `worker: deliveryFailed ×3`.
 * Needs the token's Analytics Read permission on the zone, beyond the account permissions.
 */
export const emailRoutingKind: CheckKind<EmailRoutingParams> = {
    integrations: ['cloudflareApi'],
    async run(params, { env, signal, now }) {
        const to = now - ANALYTICS_DELAY_MS
        const from = to - durationMs(params.within)
        const zone = await graphqlZone<{
            emailRoutingAdaptiveGroups: {
                count: number
                dimensions: { action: string; status: string; isSpam: number }
            }[]
        }>(
            env,
            params.zoneId,
            `query ($zone: String!, $from: Time!, $to: Time!) {
                viewer { zones(filter: { zoneTag: $zone }) {
                    emailRoutingAdaptiveGroups(
                        limit: 1000
                        filter: { datetime_geq: $from, datetime_lt: $to }
                    ) { count dimensions { action status isSpam } }
                } }
            }`,
            {
                from: new Date(from).toISOString(),
                to: new Date(to).toISOString(),
            },
            signal,
        )

        let received = 0
        let handled = 0
        let spam = 0
        const failures = new Map<string, number>()
        for (const row of zone.emailRoutingAdaptiveGroups) {
            const { action, status, isSpam } = row.dimensions
            received += row.count
            if (isSpam) spam += row.count
            if (
                status === 'delivered' ||
                (action === 'worker' && status === 'dropped')
            ) {
                handled += row.count
                continue
            }
            const outcome = `${action}: ${status}`
            failures.set(outcome, (failures.get(outcome) ?? 0) + row.count)
        }
        const failed = received - handled
        const components = outcomeChips(failures)
        const over = lastWindow(params.within)
        return {
            status: 'pass',
            message:
                received === 0
                    ? `No mail received over ${over}`
                    : `${handled} of ${plural(received, 'message')} handled over ${over}${spam > 0 ? `; ${spam} marked as spam` : ''}`,
            metrics: { received, handled, failed, spam },
            ...(components.length > 0 && { components }),
        }
    },
}

export function emailRouting(
    id: string,
    options: Pick<EmailRoutingParams, 'zoneId'> &
        Partial<EmailRoutingParams> &
        CheckOptions,
) {
    const { zoneId, within = '1h', ...check } = options
    return defineCheck(id, 'emailRouting', { zoneId, within }, check)
}

// Email Sending quota (account-wide)

export type EmailSendingQuotaParams = Record<string, never>

/**
 * The account's Email Sending quota and how much of it is used, from
 * `/email/sending/limits`. Every sending domain in the account shares the one quota, and
 * once it's used up Cloudflare refuses further mail (`E_DAILY_LIMIT_EXCEEDED`) until it
 * resets, so sign-in links and the like stop going out. Mail to the account's verified
 * destination addresses doesn't count. The check fails only when the limits can't be read;
 * rules on its metrics raise the alerts:
 * - `quota`, `sent`: the quota and what was sent against it in the current window (a day,
 *   or an hour)
 * - `usedShare`: sent ÷ quota (0..1, or more once over)
 * - `overQuota`: 1 once the quota is used up, else 0
 * - `verifiedOnly`: 1 when the account may only send to its verified addresses (the
 *   Workers Free plan), else 0
 *
 * Needs the token's Email Sending Read permission. While Cloudflare hasn't resolved a quota
 * yet, the check passes without the quota metrics.
 */
export const emailSendingQuotaKind: CheckKind<EmailSendingQuotaParams> = {
    integrations: ['cloudflareApi'],
    async run(_params, { env, signal }): Promise<CheckOutcome> {
        const { quota, usage, recipientMode } = await emailSendingLimits(
            env,
            signal,
        )
        const verifiedOnly = recipientMode === 'verified_only' ? 1 : 0
        const restriction = verifiedOnly ? '; only to verified addresses' : ''
        if (!quota || !usage)
            return {
                status: 'pass',
                message: `No sending quota known yet${restriction}`,
                metrics: { verifiedOnly },
            }
        const window = quota.unit === 'hour' ? 'this hour' : 'today'
        const usedShare =
            quota.value > 0
                ? Math.round((usage.sent / quota.value) * 1000) / 1000
                : usage.over_quota
                  ? 1
                  : 0
        return {
            status: 'pass',
            message: `${usage.over_quota ? 'Quota used up: ' : ''}${usage.sent} of ${plural(quota.value, 'email')} sent ${window}${restriction}`,
            metrics: {
                quota: quota.value,
                sent: usage.sent,
                usedShare,
                overQuota: usage.over_quota ? 1 : 0,
                verifiedOnly,
            },
        }
    },
}

export function emailSendingQuota(id: string, options: CheckOptions) {
    return defineCheck(id, 'emailSendingQuota', {}, options)
}
