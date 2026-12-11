import { graphql } from '../cloudflare.ts'
import { type CheckOptions, defineCheck } from '../definitions.ts'
import { type Duration, durationMs } from '../duration.ts'
import { lastWindow, plural } from './cloudflare.ts'
import type { CheckComponent, CheckKind } from './types.ts'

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
