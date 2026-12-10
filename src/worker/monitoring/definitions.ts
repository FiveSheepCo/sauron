import type { Area } from '../../shared/areas.ts'
import type { CheckKindName, CheckParams } from './checks/index.ts'
import type { Condition } from './conditions.ts'
import type { Duration } from './duration.ts'
import type { Schedule } from './schedules.ts'

/**
 * - `critical`: something is down or about to break (payments failing, credits running out).
 * - `warning`: something is wrong with a service (raised error rates).
 * - `notice`: a known condition worth keeping in view that isn't a malfunction and won't go
 *   away soon, such as AI spend above half of proceeds. Tracked and emailed like the others
 *   (once when it starts, once when it ends, no reminders by default), but it never changes a
 *   service's status on the dashboard.
 */
export type Severity = 'critical' | 'warning' | 'notice'

/** When to raise an incident for a check, and how loud. */
export type Rule = {
    /** Stable ID, unique within the check. Incidents are tracked per check and rule. */
    id: string
    when: Condition
    severity: Severity
    /**
     * What the alert says is wrong, such as "AI spend is over half of proceeds". Without it,
     * alerts say the check is failing, which suits rules on failures but not on metrics.
     */
    title?: string
    /** Consecutive runs without the condition before the incident resolves. */
    resolveAfter?: number
    /** Resend while the incident stays open; `null` for never. Notices default to never. */
    remindEvery?: Duration | null
    /**
     * `false` keeps the rule's incidents on the dashboard only: they open, show, and resolve
     * like any other, but send nothing (no alert, reminder, or recovery notice). For conditions
     * worth seeing but not worth an email, such as a provider's API being down for a while.
     */
    notify?: boolean
}

/** Settings shared by checks; each level (global, service, check) can override them. */
export type AlertSettings = {
    rules?: Rule[]
    resolveAfter?: number
    remindEvery?: Duration | null
    /** How long a single run may take before it counts as failed. */
    timeout?: Duration
}

export type CheckOptions = AlertSettings & {
    /** Display name; defaults to the ID. Changing it keeps the check's history. */
    name?: string
    every: Schedule
    /**
     * The dashboard areas the check is shown in, when they differ from its service's (an AI
     * spend check of a backend service belongs to AI). Its status counts once overall either way.
     */
    areas?: Area[]
}

export type CheckDefinition<K extends CheckKindName = CheckKindName> = {
    /** Stable ID, unique within the service. History is stored under it. */
    id: string
    kind: K
    params: CheckParams<K>
    name?: string
    every: Schedule
    areas?: Area[]
} & AlertSettings

/** Used by each check kind's builder (see `checks/reachability.ts`). */
export function defineCheck<K extends CheckKindName>(
    id: string,
    kind: K,
    params: CheckParams<K>,
    options: CheckOptions,
): CheckDefinition<K> {
    return { id, kind, params, ...options }
}

/** Defines an alert rule. */
export function rule(
    id: string,
    when: Condition,
    severity: Severity,
    options: Pick<
        Rule,
        'title' | 'resolveAfter' | 'remindEvery' | 'notify'
    > = {},
): Rule {
    return { id, when, severity, ...options }
}

export type ServiceDefinition = {
    /** Stable ID, unique across Sauron. */
    id: string
    name: string
    description?: string
    /** The dashboard area its checks are shown in, unless a check says otherwise. */
    area?: Area
    /**
     * The Cloudflare Workers the service runs on, when no check names them already (a
     * `workerErrors` check names its Worker). The inventory check warns about Workers that no
     * service claims.
     */
    workers?: string[]
    checks: CheckDefinition[]
} & AlertSettings

export function service(
    id: string,
    options: Omit<ServiceDefinition, 'id'>,
): ServiceDefinition {
    return { id, ...options }
}

export type EmailChannel = {
    type: 'email'
    from: { email: string; name: string }
    to: string[]
    replyTo?: string
}

/** Sends alerts by email through Cloudflare Email Sending. */
export function email(options: Omit<EmailChannel, 'type'>): EmailChannel {
    return { type: 'email', ...options }
}

export type NotificationChannel = EmailChannel
