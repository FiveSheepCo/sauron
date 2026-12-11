import type { CheckComponent, CheckStatus } from './checks/types.ts'
import type { HistoryEntry } from './conditions.ts'
import type { Severity } from './definitions.ts'

export type CheckResult = {
    checkKey: string
    ranAt: number
    status: CheckStatus
    latencyMs: number | null
    message: string
    metrics: Record<string, number> | null
}

export type CheckState = {
    checkKey: string
    status: CheckStatus
    statusSince: number
    lastRanAt: number
    lastMessage: string
    lastLatencyMs: number | null
    lastComponents: CheckComponent[] | null
    lastMetrics: Record<string, number> | null
    consecutiveFailures: number
    consecutivePasses: number
}

export type NotificationType = 'opened' | 'reminder' | 'resolved'

export type Incident = {
    id: string
    /**
     * The incident's number (#12), assigned when it's first saved. Missing on an incident the
     * engine just opened, until the store has saved it.
     */
    number?: number
    checkKey: string
    serviceId: string
    ruleId: string
    severity: Severity
    status: 'open' | 'resolved'
    openedAt: number
    resolvedAt: number | null
    lastFailureAt: number
    lastMessage: string
    clearStreak: number
    lastNotifiedAt: number | null
    pendingNotification: NotificationType | null
    /** Who resolved it by hand (an Access identity); null when it recovered on its own. */
    resolvedBy: string | null
    /** Why it was resolved by hand; null otherwise. */
    resolution: string | null
    /**
     * Resolved by hand while its rule still fires: no new incident opens for the check and rule
     * until the condition clears.
     */
    held: boolean
}

export type IncidentEventType =
    | 'opened'
    | 'changed'
    | 'notified'
    | 'notify_failed'
    | 'resolved'

export type IncidentEvent = {
    incidentId: string
    at: number
    type: IncidentEventType
    message: string
    data: unknown
}

/** Everything one run writes. Saved together, in one transaction. */
export type Changes = {
    results: CheckResult[]
    states: CheckState[]
    incidents: Incident[]
    events: IncidentEvent[]
}

export function emptyChanges(): Changes {
    return { results: [], states: [], incidents: [], events: [] }
}

export interface Store {
    /** Latest state of the given checks, or of all checks. */
    getStates(checkKeys?: string[]): Promise<CheckState[]>
    /** Incidents that are open, still have a notification to send, or are held. */
    getActiveIncidents(checkKeys?: string[]): Promise<Incident[]>
    /** Runs of a check since a time, newest first. */
    getHistory(checkKey: string, since: number): Promise<HistoryEntry[]>
    save(changes: Changes): Promise<void>
    /** The numbers of saved incidents, by ID. */
    getIncidentNumbers(ids: string[]): Promise<Map<string, number>>
}

type StateRow = {
    check_key: string
    status: CheckStatus
    status_since: number
    last_ran_at: number
    last_message: string
    last_latency_ms: number | null
    last_components: string | null
    last_metrics: string | null
    consecutive_failures: number
    consecutive_passes: number
}

/** A row of the `incidents` table. */
export type IncidentRow = {
    id: string
    check_key: string
    service_id: string
    rule_id: string
    severity: Severity
    status: 'open' | 'resolved'
    opened_at: number
    resolved_at: number | null
    last_failure_at: number
    last_message: string
    clear_streak: number
    last_notified_at: number | null
    pending_notification: NotificationType | null
    number: number | null
    resolved_by: string | null
    resolution: string | null
    held: number
}

export function incidentFromRow(row: IncidentRow): Incident {
    return {
        id: row.id,
        ...(row.number !== null && { number: row.number }),
        checkKey: row.check_key,
        serviceId: row.service_id,
        ruleId: row.rule_id,
        severity: row.severity,
        status: row.status,
        openedAt: row.opened_at,
        resolvedAt: row.resolved_at,
        lastFailureAt: row.last_failure_at,
        lastMessage: row.last_message,
        clearStreak: row.clear_streak,
        lastNotifiedAt: row.last_notified_at,
        pendingNotification: row.pending_notification,
        resolvedBy: row.resolved_by,
        resolution: row.resolution,
        held: row.held === 1,
    }
}

/** Store backed by Sauron's D1 database (see migrations/). */
export class D1Store implements Store {
    constructor(private readonly db: D1Database) {}

    async getStates(checkKeys?: string[]) {
        const statement = checkKeys
            ? this.db
                  .prepare(
                      'SELECT * FROM check_state WHERE check_key IN (SELECT value FROM json_each(?))',
                  )
                  .bind(JSON.stringify(checkKeys))
            : this.db.prepare('SELECT * FROM check_state')
        const { results } = await statement.all<StateRow>()
        return results.map(row => ({
            checkKey: row.check_key,
            status: row.status,
            statusSince: row.status_since,
            lastRanAt: row.last_ran_at,
            lastMessage: row.last_message,
            lastLatencyMs: row.last_latency_ms,
            lastComponents: row.last_components
                ? (JSON.parse(row.last_components) as CheckComponent[])
                : null,
            lastMetrics: row.last_metrics
                ? (JSON.parse(row.last_metrics) as Record<string, number>)
                : null,
            consecutiveFailures: row.consecutive_failures,
            consecutivePasses: row.consecutive_passes,
        }))
    }

    async getActiveIncidents(checkKeys?: string[]) {
        const active =
            "(status = 'open' OR pending_notification IS NOT NULL OR held = 1)"
        const statement = checkKeys
            ? this.db
                  .prepare(
                      `SELECT * FROM incidents WHERE ${active} AND check_key IN (SELECT value FROM json_each(?))`,
                  )
                  .bind(JSON.stringify(checkKeys))
            : this.db.prepare(`SELECT * FROM incidents WHERE ${active}`)
        const { results } = await statement.all<IncidentRow>()
        return results.map(incidentFromRow)
    }

    async getIncidentNumbers(ids: string[]) {
        if (ids.length === 0) return new Map<string, number>()
        const { results } = await this.db
            .prepare(
                'SELECT id, number FROM incidents WHERE id IN (SELECT value FROM json_each(?)) AND number IS NOT NULL',
            )
            .bind(JSON.stringify(ids))
            .all<{ id: string; number: number }>()
        return new Map(results.map(row => [row.id, row.number]))
    }

    async getHistory(checkKey: string, since: number) {
        const { results } = await this.db
            .prepare(
                'SELECT ran_at, status FROM check_results WHERE check_key = ? AND ran_at >= ? ORDER BY ran_at DESC',
            )
            .bind(checkKey, since)
            .all<{ ran_at: number; status: CheckStatus }>()
        return results.map(row => ({ ranAt: row.ran_at, status: row.status }))
    }

    async save(changes: Changes) {
        const statements: D1PreparedStatement[] = []

        for (const result of changes.results) {
            statements.push(
                this.db
                    .prepare(
                        'INSERT INTO check_results (check_key, ran_at, status, latency_ms, message, metrics) VALUES (?, ?, ?, ?, ?, ?)',
                    )
                    .bind(
                        result.checkKey,
                        result.ranAt,
                        result.status,
                        result.latencyMs,
                        result.message,
                        result.metrics ? JSON.stringify(result.metrics) : null,
                    ),
            )
        }

        for (const state of changes.states) {
            statements.push(
                this.db
                    .prepare(
                        `INSERT INTO check_state (check_key, status, status_since, last_ran_at, last_message, last_latency_ms, last_components, last_metrics, consecutive_failures, consecutive_passes)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                         ON CONFLICT (check_key) DO UPDATE SET
                            status = excluded.status,
                            status_since = excluded.status_since,
                            last_ran_at = excluded.last_ran_at,
                            last_message = excluded.last_message,
                            last_latency_ms = excluded.last_latency_ms,
                            last_components = excluded.last_components,
                            last_metrics = excluded.last_metrics,
                            consecutive_failures = excluded.consecutive_failures,
                            consecutive_passes = excluded.consecutive_passes`,
                    )
                    .bind(
                        state.checkKey,
                        state.status,
                        state.statusSince,
                        state.lastRanAt,
                        state.lastMessage,
                        state.lastLatencyMs,
                        state.lastComponents
                            ? JSON.stringify(state.lastComponents)
                            : null,
                        state.lastMetrics
                            ? JSON.stringify(state.lastMetrics)
                            : null,
                        state.consecutiveFailures,
                        state.consecutivePasses,
                    ),
            )
        }

        // Incidents before their events, which reference them.
        for (const incident of changes.incidents) {
            statements.push(
                this.db
                    .prepare(
                        // A new incident takes the next number; an existing one keeps its own.
                        // A run that loaded the incident before someone resolved it by hand
                        // doesn't know about that, and must not reopen it: such updates are
                        // skipped (the WHERE).
                        `INSERT INTO incidents (id, check_key, service_id, rule_id, severity, status, opened_at, resolved_at, last_failure_at, last_message, clear_streak, last_notified_at, pending_notification, resolved_by, resolution, held, number)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(number), 0) + 1 FROM incidents))
                         ON CONFLICT (id) DO UPDATE SET
                            severity = excluded.severity,
                            status = excluded.status,
                            resolved_at = excluded.resolved_at,
                            last_failure_at = excluded.last_failure_at,
                            last_message = excluded.last_message,
                            clear_streak = excluded.clear_streak,
                            last_notified_at = excluded.last_notified_at,
                            pending_notification = excluded.pending_notification,
                            resolved_by = excluded.resolved_by,
                            resolution = excluded.resolution,
                            held = excluded.held
                         WHERE incidents.resolved_by IS NULL OR excluded.resolved_by IS NOT NULL`,
                    )
                    .bind(
                        incident.id,
                        incident.checkKey,
                        incident.serviceId,
                        incident.ruleId,
                        incident.severity,
                        incident.status,
                        incident.openedAt,
                        incident.resolvedAt,
                        incident.lastFailureAt,
                        incident.lastMessage,
                        incident.clearStreak,
                        incident.lastNotifiedAt,
                        incident.pendingNotification,
                        incident.resolvedBy,
                        incident.resolution,
                        incident.held ? 1 : 0,
                    ),
            )
        }

        for (const event of changes.events) {
            statements.push(
                this.db
                    .prepare(
                        'INSERT INTO incident_events (incident_id, at, type, message, data) VALUES (?, ?, ?, ?, ?)',
                    )
                    .bind(
                        event.incidentId,
                        event.at,
                        event.type,
                        event.message,
                        event.data === undefined || event.data === null
                            ? null
                            : JSON.stringify(event.data),
                    ),
            )
        }

        if (statements.length > 0) {
            await this.db.batch(statements)
        }
    }
}
