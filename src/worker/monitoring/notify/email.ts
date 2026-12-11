import { describeCondition } from '../conditions.ts'
import type { EmailChannel } from '../definitions.ts'
import type { Notification, Notifier } from '../engine.ts'

/** Sends alerts through a Cloudflare Email Sending binding. */
export function emailNotifier(
    binding: SendEmail,
    channel: EmailChannel,
): Notifier {
    return {
        async send(notification) {
            const message = composeAlert(notification)
            await binding.send({
                from: channel.from,
                to: channel.to,
                ...(channel.replyTo ? { replyTo: channel.replyTo } : {}),
                subject: message.subject,
                text: message.text,
                html: message.html,
            })
        },
    }
}

/** Sends through every channel; fails if any channel fails, so the alert is retried. */
export function allOf(notifiers: Notifier[]): Notifier {
    return {
        async send(notification) {
            const results = await Promise.allSettled(
                notifiers.map(notifier => notifier.send(notification)),
            )
            const failure = results.find(result => result.status === 'rejected')
            if (failure) throw failure.reason
        },
    }
}

export type ComposedAlert = { subject: string; text: string; html: string }

/**
 * Builds the alert email. Contains only check names, statuses, and check messages, and for an
 * incident resolved by hand, who resolved it and the reason they gave.
 */
export function composeAlert({
    type,
    incident,
    check,
    rule,
    dashboardUrl,
    now,
}: Notification): ComposedAlert {
    const severity = incident.severity.toUpperCase()
    // A titled rule names the problem itself; otherwise the check is what fails.
    const problem = rule?.title && `${check.serviceName}: ${rule.title}`
    const target = `${check.serviceName}: ${check.name}`

    // The incident's number, so emails and the dashboard can be matched up.
    const tag = incident.number !== undefined ? ` #${incident.number}` : ''
    // Resolved by hand: say who did and why, since nothing recovered on its own.
    const manual = type === 'resolved' && incident.resolvedBy !== null
    const subject = manual
        ? `[RESOLVED${tag}] ${problem ?? target}, resolved by hand`
        : problem
          ? type === 'resolved'
              ? `[RESOLVED${tag}] ${problem}`
              : `[${severity}${tag}] ${type === 'reminder' ? 'Still open: ' : ''}${problem}`
          : type === 'opened'
            ? `[${severity}${tag}] ${target} is failing`
            : type === 'reminder'
              ? `[${severity}${tag}] Still failing: ${target}`
              : `[RESOLVED${tag}] ${target} recovered`
    const incidentUrl =
        incident.number !== undefined
            ? `${dashboardUrl.replace(/\/$/, '')}/incidents/${incident.number}`
            : dashboardUrl

    const lines: [string, string][] = [
        ['Service', check.serviceName],
        ['Check', check.name],
        ['Severity', incident.severity],
        [
            'Rule',
            rule
                ? `${rule.id}: ${describeCondition(rule.when)}`
                : `${incident.ruleId} (no longer configured)`,
        ],
        [
            type === 'resolved' ? 'Last failure' : 'Latest result',
            incident.lastMessage,
        ],
        ['Started', formatTime(incident.openedAt)],
    ]
    if (manual && incident.resolvedAt !== null) {
        lines.push(['Resolved by', incident.resolvedBy ?? ''])
        lines.push(['Reason', incident.resolution ?? ''])
        lines.push(['Resolved', formatTime(incident.resolvedAt)])
        lines.push([
            'Open for',
            formatDuration(incident.resolvedAt - incident.openedAt),
        ])
    } else if (type === 'resolved' && incident.resolvedAt !== null) {
        lines.push(['Recovered', formatTime(incident.resolvedAt)])
        lines.push([
            'Duration',
            formatDuration(incident.resolvedAt - incident.openedAt),
        ])
    } else {
        lines.push(['Open for', formatDuration(now - incident.openedAt)])
    }

    const intro = manual
        ? `Resolved by hand: ${problem ?? target}.`
        : problem
          ? type === 'opened'
              ? `${problem}.`
              : type === 'reminder'
                ? `Still the case: ${problem}.`
                : incident.lastNotifiedAt === null
                  ? `Resolved before the alert could be delivered: ${problem}.`
                  : `Resolved, no longer the case: ${problem}.`
          : type === 'opened'
            ? `${target} is failing.`
            : type === 'reminder'
              ? `${target} is still failing.`
              : incident.lastNotifiedAt === null
                ? `${target} failed and recovered before the alert could be delivered.`
                : `${target} has recovered.`
    // A notice isn't an outage: say so, so nobody goes looking for one.
    const note = manual
        ? incident.held
            ? 'If the condition is still there, no new alert is sent for it until it clears and comes back.'
            : null
        : incident.severity === 'notice' && type === 'opened'
          ? `This is a notice: no service is affected.${rule?.remindEveryMs === null ? ' The next email comes when it ends.' : ''}`
          : null
    const footer = 'Sent by Sauron. Replies to this address are not read.'

    const text = [
        intro,
        ...(note ? ['', note] : []),
        '',
        ...lines.map(([label, value]) => `${label}: ${value}`),
        '',
        `${incident.number !== undefined ? 'Incident' : 'Dashboard'}: ${incidentUrl}`,
        '',
        `-- ${footer}`,
    ].join('\n')

    const accent =
        type === 'resolved'
            ? '#1f8a4c'
            : incident.severity === 'critical'
              ? '#c92a2a'
              : incident.severity === 'warning'
                ? '#b7791f'
                : '#6b5f59'
    const html = `<!doctype html>
<html><body style="margin:0;padding:24px;background:#f6f3ef;font-family:-apple-system,'Segoe UI',Roboto,sans-serif;color:#1d1715">
<table role="presentation" style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e4dcd4;border-radius:12px;border-collapse:separate" cellpadding="0" cellspacing="0">
<tr><td style="padding:20px 24px;border-bottom:4px solid ${accent}">
<div style="font-size:12px;letter-spacing:0.12em;text-transform:uppercase;color:${accent};font-weight:700">${escapeHtml(type === 'resolved' ? 'Resolved' : severity)}</div>
<div style="font-size:18px;font-weight:600;margin-top:4px">${escapeHtml(intro)}</div>
${note ? `<div style="font-size:14px;color:#6b5f59;margin-top:8px">${escapeHtml(note)}</div>\n` : ''}</td></tr>
<tr><td style="padding:16px 24px">
<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;font-size:14px">
${lines
    .map(
        ([label, value]) =>
            `<tr><td style="padding:4px 12px 4px 0;color:#6b5f59;white-space:nowrap;vertical-align:top">${escapeHtml(label)}</td><td style="padding:4px 0">${escapeHtml(value)}</td></tr>`,
    )
    .join('\n')}
</table>
<p style="margin:20px 0 0"><a href="${escapeHtml(incidentUrl)}" style="display:inline-block;background:#1d1715;color:#ffffff;text-decoration:none;padding:8px 14px;border-radius:8px;font-size:14px">${incident.number !== undefined ? `Open incident #${incident.number}` : 'Open Sauron'}</a></p>
</td></tr>
<tr><td style="padding:12px 24px;font-size:12px;color:#6b5f59;border-top:1px solid #e4dcd4">${escapeHtml(footer)}</td></tr>
</table>
</body></html>`

    return { subject, text, html }
}

function formatTime(ms: number) {
    return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

function formatDuration(ms: number) {
    const minutes = Math.max(0, Math.round(ms / 60_000))
    if (minutes < 1) return 'less than a minute'
    if (minutes < 60) return `${minutes} min`
    const hours = Math.floor(minutes / 60)
    const rest = minutes % 60
    if (hours < 48) return rest ? `${hours} h ${rest} min` : `${hours} h`
    return `${Math.floor(hours / 24)} days ${hours % 24} h`
}

function escapeHtml(value: string) {
    return value
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;')
}
