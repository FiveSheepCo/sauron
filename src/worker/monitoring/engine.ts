import { CHECK_KINDS, type CheckKinds } from './checks/index.ts'
import type { CheckOutcome } from './checks/types.ts'
import {
    describeCondition,
    type EvaluationContext,
    evaluate,
    type HistoryEntry,
} from './conditions.ts'
import type { Monitoring, ResolvedCheck, ResolvedRule } from './config.ts'
import type { Schedule } from './schedules.ts'
import {
    type Changes,
    type CheckState,
    emptyChanges,
    type Incident,
    type NotificationType,
    type Store,
} from './store.ts'

export type Notification = {
    type: NotificationType
    incident: Incident
    check: ResolvedCheck
    /** Missing when the rule has since been removed from the configuration. */
    rule: ResolvedRule | undefined
    dashboardUrl: string
    now: number
}

/** Delivers alerts. Throws if delivery failed, so the notification is retried on a later run. */
export interface Notifier {
    send(notification: Notification): Promise<void>
}

export type RunOptions = {
    store: Store
    notifier: Notifier
    env: Env
    kinds?: CheckKinds
    now?: () => number
    newId?: () => string
}

export type RunSummary = {
    schedule: Schedule
    checks: number
    failed: number
    opened: number
    resolved: number
    notified: number
    notifyFailed: number
}

/**
 * Runs every check on a schedule, stores the results, opens and resolves incidents, and sends
 * their notifications.
 *
 * Changes are saved before notifications go out, with the notification marked as pending; it's
 * cleared once sent. A failed send therefore stays pending and is retried on the next run,
 * and a failed save never leads to an alert about an incident that wasn't recorded.
 */
export async function runChecks(
    monitoring: Monitoring,
    schedule: Schedule,
    options: RunOptions,
): Promise<RunSummary> {
    const { store, notifier, env } = options
    const kinds = options.kinds ?? CHECK_KINDS
    const clock = options.now ?? Date.now
    const newId = options.newId ?? (() => crypto.randomUUID())

    const summary: RunSummary = {
        schedule,
        checks: 0,
        failed: 0,
        opened: 0,
        resolved: 0,
        notified: 0,
        notifyFailed: 0,
    }
    const checks = monitoring.checks.filter(check => check.every === schedule)
    if (checks.length === 0) return summary
    summary.checks = checks.length

    const now = clock()
    const keys = checks.map(check => check.key)
    const [outcomes, states, activeIncidents] = await Promise.all([
        Promise.all(
            checks.map(check => runCheck(check, kinds, env, now, monitoring)),
        ),
        store.getStates(keys),
        store.getActiveIncidents(keys),
    ])
    const stateByKey = new Map(states.map(state => [state.checkKey, state]))

    const changes = emptyChanges()
    // Latest version of every incident touched or still pending, by ID.
    const incidents = new Map(
        activeIncidents.map(incident => [incident.id, incident]),
    )

    for (const [i, check] of checks.entries()) {
        const outcome = outcomes[i] as CheckOutcome
        if (outcome.status === 'fail') summary.failed++

        const state = nextState(
            stateByKey.get(check.key),
            check.key,
            outcome,
            now,
        )
        changes.states.push(state)
        changes.results.push({
            checkKey: check.key,
            ranAt: now,
            status: outcome.status,
            latencyMs: outcome.latencyMs ?? null,
            message: outcome.message,
            metrics: outcome.metrics ?? null,
        })

        const context: EvaluationContext = {
            now,
            outcome,
            consecutiveFailures: state.consecutiveFailures,
            consecutivePasses: state.consecutivePasses,
            history: memoize(async ms => {
                // The current run isn't saved yet, so add it in front.
                const earlier = await store.getHistory(check.key, now - ms)
                return [
                    { ranAt: now, status: outcome.status },
                    ...earlier,
                ] satisfies HistoryEntry[]
            }),
        }

        const openForCheck = activeIncidents.filter(
            incident =>
                incident.checkKey === check.key && incident.status === 'open',
        )
        const heldForCheck = activeIncidents.filter(
            incident => incident.checkKey === check.key && incident.held,
        )

        for (const rule of check.rules) {
            const fired = await evaluate(rule.when, context)
            const open = openForCheck.find(
                incident => incident.ruleId === rule.id,
            )
            const held = heldForCheck.find(
                incident => incident.ruleId === rule.id,
            )
            // Resolved by hand while the rule still fires: no new incident until it clears.
            if (held && !open) {
                const updated = updateHold(
                    held,
                    rule,
                    fired,
                    outcome,
                    now,
                    changes,
                )
                if (updated) {
                    incidents.set(updated.id, updated)
                    changes.incidents.push(updated)
                }
                continue
            }
            const updated = updateIncident({
                check,
                rule,
                open,
                fired,
                outcome,
                now,
                newId,
                changes,
            })
            if (updated) {
                incidents.set(updated.id, updated)
                changes.incidents.push(updated)
                if (!open) summary.opened++
                if (updated.status === 'resolved') summary.resolved++
            }
        }

        // A hold whose rule was removed from the configuration can never clear on its own.
        for (const orphan of heldForCheck.filter(
            incident => !check.rules.some(rule => rule.id === incident.ruleId),
        )) {
            const released: Incident = { ...orphan, held: false }
            incidents.set(released.id, released)
            changes.incidents.push(released)
        }

        // An open incident whose rule was removed from the configuration can never resolve on its own.
        for (const orphan of openForCheck.filter(
            incident => !check.rules.some(rule => rule.id === incident.ruleId),
        )) {
            // An incident that never sent anything (its rule didn't notify) stays quiet.
            const resolved: Incident = {
                ...orphan,
                status: 'resolved',
                resolvedAt: now,
                pendingNotification: hasNotified(orphan) ? 'resolved' : null,
            }
            incidents.set(resolved.id, resolved)
            changes.incidents.push(resolved)
            changes.events.push({
                incidentId: orphan.id,
                at: now,
                type: 'resolved',
                message:
                    'Resolved because its rule was removed from the configuration',
                data: null,
            })
            summary.resolved++
        }
    }

    await store.save(changes)

    // Incidents opened in this run got their numbers when saved; alerts mention them.
    const unnumbered = [...incidents.values()].filter(
        incident => incident.number === undefined,
    )
    if (unnumbered.length > 0) {
        const numbers = await store.getIncidentNumbers(
            unnumbered.map(incident => incident.id),
        )
        for (const incident of unnumbered) {
            const number = numbers.get(incident.id)
            if (number !== undefined) incident.number = number
        }
    }

    // Send every pending notification, including ones that failed on earlier runs.
    const followUp = emptyChanges()
    const checkByKey = new Map(checks.map(check => [check.key, check]))
    for (const incident of incidents.values()) {
        const type = incident.pendingNotification
        const check = checkByKey.get(incident.checkKey)
        if (!type || !check) continue
        const rule = check.rules.find(
            candidate => candidate.id === incident.ruleId,
        )
        try {
            await notifier.send({
                type,
                incident,
                check,
                rule,
                dashboardUrl: monitoring.config.dashboardUrl,
                now,
            })
            followUp.incidents.push({
                ...incident,
                pendingNotification: null,
                lastNotifiedAt: now,
            })
            followUp.events.push({
                incidentId: incident.id,
                at: now,
                type: 'notified',
                message: `Sent the ${type} notification`,
                data: null,
            })
            summary.notified++
        } catch (error) {
            console.error(
                `Sending the ${type} notification for ${incident.checkKey} failed`,
                error,
            )
            followUp.events.push({
                incidentId: incident.id,
                at: now,
                type: 'notify_failed',
                message: `Sending the ${type} notification failed; retrying on the next run`,
                data: {
                    error:
                        error instanceof Error ? error.message : String(error),
                },
            })
            summary.notifyFailed++
        }
    }
    await store.save(followUp)

    return summary
}

/** Runs one check, turning errors and timeouts into failed outcomes. */
async function runCheck(
    check: ResolvedCheck,
    kinds: CheckKinds,
    env: Env,
    now: number,
    monitoring: Monitoring,
): Promise<CheckOutcome> {
    const kind = kinds[check.kind]
    if (!kind) {
        return { status: 'fail', message: `Unknown check kind "${check.kind}"` }
    }

    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<CheckOutcome>(resolve => {
        timer = setTimeout(() => {
            controller.abort(
                new DOMException('Check timed out', 'TimeoutError'),
            )
            resolve({
                status: 'fail',
                message: `Timed out after ${Math.round(check.timeoutMs / 1000)} s`,
            })
        }, check.timeoutMs)
    })

    try {
        return await Promise.race([
            kind.run(check.params as never, {
                env,
                signal: controller.signal,
                now,
                monitoring,
            }),
            timeout,
        ])
    } catch (error) {
        console.error(`Check ${check.key} crashed`, error)
        return {
            status: 'fail',
            message: `Check error: ${error instanceof Error ? error.message : String(error)}`,
        }
    } finally {
        clearTimeout(timer)
    }
}

function nextState(
    previous: CheckState | undefined,
    checkKey: string,
    outcome: CheckOutcome,
    now: number,
): CheckState {
    const passed = outcome.status === 'pass'
    return {
        checkKey,
        status: outcome.status,
        statusSince:
            previous && previous.status === outcome.status
                ? previous.statusSince
                : now,
        lastRanAt: now,
        lastMessage: outcome.message,
        lastLatencyMs: outcome.latencyMs ?? null,
        lastComponents: outcome.components ?? null,
        lastMetrics: outcome.metrics ?? null,
        consecutiveFailures: passed
            ? 0
            : (previous?.consecutiveFailures ?? 0) + 1,
        consecutivePasses: passed ? (previous?.consecutivePasses ?? 0) + 1 : 0,
    }
}

type IncidentUpdate = {
    check: ResolvedCheck
    rule: ResolvedRule
    open: Incident | undefined
    fired: boolean
    outcome: CheckOutcome
    now: number
    newId: () => string
    changes: Changes
}

/** Applies one rule's result to its incident. Returns the incident if it changed. */
function updateIncident({
    check,
    rule,
    open,
    fired,
    outcome,
    now,
    newId,
    changes,
}: IncidentUpdate): Incident | undefined {
    if (fired && !open) {
        const incident: Incident = {
            id: newId(),
            checkKey: check.key,
            serviceId: check.serviceId,
            ruleId: rule.id,
            severity: rule.severity,
            status: 'open',
            openedAt: now,
            resolvedAt: null,
            lastFailureAt: now,
            lastMessage: outcome.message,
            clearStreak: 0,
            lastNotifiedAt: null,
            pendingNotification: rule.notify ? 'opened' : null,
            resolvedBy: null,
            resolution: null,
            held: false,
        }
        changes.events.push({
            incidentId: incident.id,
            at: now,
            type: 'opened',
            message: `${check.name} ${describeCondition(rule.when)}: ${outcome.message}`,
            data: { outcome },
        })
        return incident
    }

    if (fired && open) {
        const incident: Incident = {
            ...open,
            severity: rule.severity,
            clearStreak: 0,
            lastFailureAt: now,
            lastMessage: outcome.message,
        }
        // The rule's severity was changed in the configuration (a warning made a notice, say).
        if (rule.severity !== open.severity) {
            changes.events.push({
                incidentId: open.id,
                at: now,
                type: 'changed',
                message: `Severity changed from ${open.severity} to ${rule.severity}`,
                data: null,
            })
        }
        // Only failures go on the timeline: a passing run that still fires a rule (such as a
        // spend threshold on its metrics) would otherwise add an entry on every run.
        if (outcome.status === 'fail' && outcome.message !== open.lastMessage) {
            changes.events.push({
                incidentId: open.id,
                at: now,
                type: 'changed',
                message: outcome.message,
                data: { outcome },
            })
        }
        const lastContact = open.lastNotifiedAt ?? open.openedAt
        if (
            rule.notify &&
            !open.pendingNotification &&
            rule.remindEveryMs !== null &&
            now - lastContact >= rule.remindEveryMs
        ) {
            incident.pendingNotification = 'reminder'
        }
        return incident
    }

    if (!fired && open) {
        // Only passing runs count towards recovery. A failure that doesn't (yet) fire the rule
        // again, such as the first failure after a couple of passes, starts the count over.
        if (outcome.status === 'fail') {
            return {
                ...open,
                clearStreak: 0,
                lastFailureAt: now,
                lastMessage: outcome.message,
            }
        }
        const clearStreak = open.clearStreak + 1
        if (clearStreak < rule.resolveAfter) {
            return { ...open, clearStreak }
        }
        changes.events.push({
            incidentId: open.id,
            at: now,
            type: 'resolved',
            message: `Recovered: ${outcome.message}`,
            data: { outcome },
        })
        return {
            ...open,
            clearStreak,
            status: 'resolved',
            resolvedAt: now,
            // A recovery notice replaces any notification still waiting to go out. A rule that
            // doesn't notify sends none, unless its incident already sent something (it
            // notified when the incident opened).
            pendingNotification:
                rule.notify || hasNotified(open) ? 'resolved' : null,
        }
    }

    return undefined
}

/**
 * Keeps a manually resolved incident's hold while its rule fires, and releases it once the rule
 * has stopped firing for `resolveAfter` passing runs, the same as an incident would resolve.
 * Releasing sends nothing; if the rule fires again after that, a new incident opens. Returns
 * the incident if it changed.
 */
function updateHold(
    held: Incident,
    rule: ResolvedRule,
    fired: boolean,
    outcome: CheckOutcome,
    now: number,
    changes: Changes,
): Incident | undefined {
    if (fired || outcome.status === 'fail') {
        return held.clearStreak === 0 ? undefined : { ...held, clearStreak: 0 }
    }
    const clearStreak = held.clearStreak + 1
    if (clearStreak < rule.resolveAfter) return { ...held, clearStreak }
    changes.events.push({
        incidentId: held.id,
        at: now,
        type: 'changed',
        message:
            'The condition has cleared; if it comes back, a new incident opens',
        data: null,
    })
    return { ...held, clearStreak, held: false }
}

/** Whether an incident sent a notification, or has one waiting to go out. */
function hasNotified(incident: Incident) {
    return (
        incident.lastNotifiedAt !== null ||
        incident.pendingNotification !== null
    )
}

function memoize<A, R>(fn: (arg: A) => Promise<R>) {
    const cache = new Map<A, Promise<R>>()
    return (arg: A) => {
        let result = cache.get(arg)
        if (!result) {
            result = fn(arg)
            cache.set(arg, result)
        }
        return result
    }
}
