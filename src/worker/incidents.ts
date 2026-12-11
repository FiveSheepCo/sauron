import type { Area } from '../shared/areas.ts'
import { mentionedNumbers } from '../shared/mentions.ts'
import { describeCondition } from './monitoring/conditions.ts'
import type { Monitoring } from './monitoring/config.ts'
import type { Severity } from './monitoring/definitions.ts'
import type { Notifier } from './monitoring/engine.ts'
import {
    incidentFromRow,
    type IncidentRow as StoredIncidentRow,
} from './monitoring/store.ts'

type IncidentRow = {
    id: string
    /** Null only for an incident saved by a Worker version from before numbers existed. */
    number: number | null
    check_key: string
    service_id: string
    rule_id: string
    severity: Severity
    status: 'open' | 'resolved'
    opened_at: number
    resolved_at: number | null
    last_message: string
    last_notified_at: number | null
    resolved_by: string | null
    resolution: string | null
    held: number
    note_count: number
    /** JSON of the note shown with the incident in lists, or null. */
    highlighted_note: string | null
}

export type IncidentSummary = {
    id: string
    /** Its number, as in `#12`. Null only for one saved before numbers existed. */
    number: number | null
    serviceId: string
    serviceName: string
    checkKey: string
    checkName: string
    ruleId: string
    /** What the rule says is wrong, when it names the problem itself. */
    ruleTitle: string | null
    severity: Severity
    status: 'open' | 'resolved'
    openedAt: number
    resolvedAt: number | null
    lastMessage: string
    /** Whether any alert about it went out. */
    notified: boolean
    /** Who resolved it by hand (an Access identity); null when it recovered on its own. */
    resolvedBy: string | null
    /** Why it was resolved by hand; null otherwise. */
    resolution: string | null
    /**
     * Resolved by hand while its rule still fired, and hasn't cleared since: no new incident
     * opens for the same problem until it does.
     */
    held: boolean
    /** How many notes the team has written on it. */
    noteCount: number
    /**
     * The note shown with the incident in lists: the pinned one, or the only one when there's
     * just one. Null otherwise.
     */
    highlightedNote: HighlightedNote | null
}

export type HighlightedNote = {
    id: number
    author: string
    body: string
    at: number
    pinned: boolean
}

export type IncidentEventView = {
    at: number
    type: 'opened' | 'changed' | 'notified' | 'notify_failed' | 'resolved'
    message: string
    /** Metrics and components of the check run behind the event, when it recorded one. */
    evidence: {
        metrics?: Record<string, number>
        components?: {
            name: string
            status: 'pass' | 'fail'
            message?: string
        }[]
        error?: string
    } | null
}

/** A message in an incident's notes thread. */
export type IncidentNoteView = {
    id: number
    author: string
    body: string
    at: number
    /** Shown with the incident in lists. At most one note per incident is pinned. */
    pinned: boolean
    /** Written by whoever is asking, so they may delete it. */
    mine: boolean
}

export type IncidentDetail = IncidentSummary & {
    rule: string | null
    events: IncidentEventView[]
    /** Newest first. */
    notes: IncidentNoteView[]
    /** Other incidents its notes mention (`#12`) that exist, in order of number. */
    mentions: IncidentSummary[]
    /** Other incidents whose notes mention it, newest first. */
    mentionedBy: IncidentSummary[]
}

const INCIDENT_COLUMNS = `id, number, check_key, service_id, rule_id, severity, status, opened_at, resolved_at, last_message, last_notified_at, resolved_by, resolution, held,
    (SELECT COUNT(*) FROM incident_notes WHERE incident_id = incidents.id) AS note_count,
    (SELECT json_object('id', n.id, 'author', n.author, 'body', n.body, 'at', n.created_at, 'pinned', n.pinned_at IS NOT NULL)
       FROM incident_notes n
      WHERE n.incident_id = incidents.id
        AND (n.pinned_at IS NOT NULL
             OR (SELECT COUNT(*) FROM incident_notes m WHERE m.incident_id = incidents.id) = 1)
      ORDER BY n.pinned_at DESC LIMIT 1) AS highlighted_note`

function summarize(monitoring: Monitoring, row: IncidentRow): IncidentSummary {
    const check = monitoring.checks.find(c => c.key === row.check_key)
    const service = monitoring.config.services.find(
        s => s.id === row.service_id,
    )
    return {
        id: row.id,
        number: row.number,
        serviceId: row.service_id,
        // Incidents outlive configuration changes; fall back to the stored IDs.
        serviceName: service?.name ?? row.service_id,
        checkKey: row.check_key,
        checkName: check?.name ?? row.check_key,
        ruleId: row.rule_id,
        ruleTitle:
            check?.rules.find(rule => rule.id === row.rule_id)?.title ?? null,
        severity: row.severity,
        status: row.status,
        openedAt: row.opened_at,
        resolvedAt: row.resolved_at,
        lastMessage: row.last_message,
        notified: row.last_notified_at !== null,
        resolvedBy: row.resolved_by,
        resolution: row.resolution,
        held: row.held === 1,
        noteCount: row.note_count,
        highlightedNote: highlightedNoteOf(row.highlighted_note),
    }
}

function highlightedNoteOf(json: string | null): HighlightedNote | null {
    if (!json) return null
    const note = JSON.parse(json) as Omit<HighlightedNote, 'pinned'> & {
        pinned: number
    }
    return { ...note, pinned: note.pinned === 1 }
}

/**
 * Incidents, newest first, `limit` at a time; pass the last `openedAt` as `before` for more.
 * With an `area`, only incidents of checks currently shown in that area.
 */
export async function listIncidents(
    monitoring: Monitoring,
    db: D1Database,
    {
        limit = 50,
        before,
        area,
    }: { limit?: number; before?: number; area?: Area } = {},
) {
    const columns = INCIDENT_COLUMNS
    const cursor = before ?? Number.MAX_SAFE_INTEGER
    const statement = area
        ? db
              .prepare(
                  `SELECT ${columns} FROM incidents
                   WHERE opened_at < ? AND check_key IN (SELECT value FROM json_each(?))
                   ORDER BY opened_at DESC LIMIT ?`,
              )
              .bind(
                  cursor,
                  JSON.stringify(
                      monitoring.checks
                          .filter(check => check.areas.includes(area))
                          .map(check => check.key),
                  ),
                  limit + 1,
              )
        : db
              .prepare(
                  `SELECT ${columns} FROM incidents WHERE opened_at < ? ORDER BY opened_at DESC LIMIT ?`,
              )
              .bind(cursor, limit + 1)
    const { results } = await statement.all<IncidentRow>()
    const page = results.slice(0, limit)
    return {
        incidents: page.map(row => summarize(monitoring, row)),
        next: results.length > limit ? (page.at(-1)?.opened_at ?? null) : null,
    }
}

/**
 * One incident with its timeline, notes, and related incidents, or null. `ref` is its number
 * (`12`) or ID. `viewer` marks their own notes.
 */
export async function getIncident(
    monitoring: Monitoring,
    db: D1Database,
    ref: string,
    viewer?: string,
): Promise<IncidentDetail | null> {
    const row = await (/^\d{1,9}$/.test(ref)
        ? db
              .prepare(
                  `SELECT ${INCIDENT_COLUMNS} FROM incidents WHERE number = ?`,
              )
              .bind(Number(ref))
        : db
              .prepare(`SELECT ${INCIDENT_COLUMNS} FROM incidents WHERE id = ?`)
              .bind(ref)
    ).first<IncidentRow>()
    if (!row) return null
    const id = row.id
    const { results } = await db
        .prepare(
            'SELECT at, type, message, data FROM incident_events WHERE incident_id = ? ORDER BY at, id',
        )
        .bind(id)
        .all<{
            at: number
            type: IncidentEventView['type']
            message: string
            data: string | null
        }>()

    const notes = await db
        .prepare(
            'SELECT id, author, body, created_at, pinned_at FROM incident_notes WHERE incident_id = ? ORDER BY created_at DESC, id DESC',
        )
        .bind(id)
        .all<{
            id: number
            author: string
            body: string
            created_at: number
            pinned_at: number | null
        }>()

    const [mentions, mentionedBy] = await Promise.all([
        incidentsByNumber(
            monitoring,
            db,
            mentionedNumbers(
                notes.results.map(note => note.body).join('\n'),
            ).filter(number => number !== row.number),
        ),
        row.number === null
            ? []
            : incidentsMentioning(monitoring, db, row.id, row.number),
    ])

    const check = monitoring.checks.find(c => c.key === row.check_key)
    const rule = check?.rules.find(r => r.id === row.rule_id)
    return {
        ...summarize(monitoring, row),
        mentions,
        mentionedBy,
        rule: rule ? describeCondition(rule.when) : null,
        events: results.map(event => ({
            at: event.at,
            type: event.type,
            message: event.message,
            evidence: evidenceOf(event.data),
        })),
        notes: notes.results.map(note => ({
            id: note.id,
            author: note.author,
            body: note.body,
            at: note.created_at,
            pinned: note.pinned_at !== null,
            mine: viewer !== undefined && note.author === viewer,
        })),
    }
}

/** The longest note accepted, in characters. */
export const MAX_NOTE_LENGTH = 10_000

/**
 * Adds a note to an incident, open or resolved. Returns null when there's no such incident.
 * Notes are the team's own words: they never change a status and never go into alerts.
 */
export async function addIncidentNote(
    db: D1Database,
    incidentId: string,
    note: { author: string; body: string; at: number },
): Promise<{ id: number } | null> {
    const row = await db
        .prepare(
            `INSERT INTO incident_notes (incident_id, author, body, created_at)
             SELECT id, ?, ?, ? FROM incidents WHERE id = ?
             RETURNING id`,
        )
        .bind(note.author, note.body, note.at, incidentId)
        .first<{ id: number }>()
    return row ?? null
}

/**
 * Deletes a note, only when `author` wrote it. Returns whether a note was deleted.
 */
export async function deleteIncidentNote(
    db: D1Database,
    incidentId: string,
    noteId: number,
    author: string,
): Promise<boolean> {
    const result = await db
        .prepare(
            'DELETE FROM incident_notes WHERE id = ? AND incident_id = ? AND author = ?',
        )
        .bind(noteId, incidentId, author)
        .run()
    return result.meta.changes > 0
}

/** The longest justification accepted for resolving an incident by hand, in characters. */
export const MAX_RESOLUTION_LENGTH = 2_000

export type ResolveResult =
    | { status: 'not-found' }
    | { status: 'already-resolved' }
    | {
          status: 'resolved'
          /** Whether the resolved notice went out; null when none was due. */
          notified: boolean | null
      }

/**
 * Resolves an open incident by hand. `reason` is required and kept with the incident, its
 * timeline, and the notice. While the rule still fires, the incident is held: no new incident
 * opens for that check and rule until the condition clears (engine.ts). An incident that sent
 * an alert gets a resolved notice, sent right away; if that fails, the check's next run
 * retries it.
 */
export async function resolveIncident(
    monitoring: Monitoring,
    db: D1Database,
    notifier: Notifier,
    ref: string,
    { by, reason, at }: { by: string; reason: string; at: number },
): Promise<ResolveResult> {
    const found = await (/^\d{1,9}$/.test(ref)
        ? db
              .prepare('SELECT * FROM incidents WHERE number = ?')
              .bind(Number(ref))
        : db.prepare('SELECT * FROM incidents WHERE id = ?').bind(ref)
    ).first<StoredIncidentRow>()
    if (!found) return { status: 'not-found' }
    if (found.status !== 'open') return { status: 'already-resolved' }

    const check = monitoring.checks.find(c => c.key === found.check_key)
    const rule = check?.rules.find(r => r.id === found.rule_id)
    // Only an incident that alerted, or still has an alert to send, sends a resolved notice.
    const pending =
        check &&
        (found.last_notified_at !== null || found.pending_notification !== null)
            ? ('resolved' as const)
            : null
    // A removed rule can't fire again, so there's nothing to hold.
    const held = rule ? 1 : 0

    // Only while it's still open: a run may have resolved it meanwhile.
    const updated = await db
        .prepare(
            `UPDATE incidents
             SET status = 'resolved', resolved_at = ?, resolved_by = ?, resolution = ?,
                 held = ?, clear_streak = 0, pending_notification = ?
             WHERE id = ? AND status = 'open'
             RETURNING *`,
        )
        .bind(at, by, reason, held, pending, found.id)
        .first<StoredIncidentRow>()
    if (!updated) return { status: 'already-resolved' }
    await db
        .prepare(
            'INSERT INTO incident_events (incident_id, at, type, message, data) VALUES (?, ?, ?, ?, ?)',
        )
        .bind(
            found.id,
            at,
            'resolved',
            `Resolved by hand by ${by}: ${reason}`,
            JSON.stringify({ resolvedBy: by, reason }),
        )
        .run()

    if (!pending || !check) return { status: 'resolved', notified: null }
    const incident = incidentFromRow(updated)
    try {
        await notifier.send({
            type: 'resolved',
            incident,
            check,
            rule,
            dashboardUrl: monitoring.config.dashboardUrl,
            now: at,
        })
    } catch (error) {
        console.error(
            `Sending the resolved notification for ${incident.checkKey} failed`,
            error,
        )
        await db
            .prepare(
                'INSERT INTO incident_events (incident_id, at, type, message, data) VALUES (?, ?, ?, ?, ?)',
            )
            .bind(
                found.id,
                at,
                'notify_failed',
                'Sending the resolved notification failed; retrying on the next run',
                JSON.stringify({
                    error:
                        error instanceof Error ? error.message : String(error),
                }),
            )
            .run()
        return { status: 'resolved', notified: false }
    }
    await db.batch([
        db
            .prepare(
                'UPDATE incidents SET pending_notification = NULL, last_notified_at = ? WHERE id = ?',
            )
            .bind(at, found.id),
        db
            .prepare(
                'INSERT INTO incident_events (incident_id, at, type, message, data) VALUES (?, ?, ?, ?, NULL)',
            )
            .bind(found.id, at, 'notified', 'Sent the resolved notification'),
    ])
    return { status: 'resolved', notified: true }
}

/** Keeps only the parts of stored evidence the dashboard shows. */
function evidenceOf(data: string | null): IncidentEventView['evidence'] {
    if (!data) return null
    const parsed = JSON.parse(data) as {
        outcome?: {
            metrics?: Record<string, number>
            components?: {
                name: string
                status: 'pass' | 'fail'
                message?: string
            }[]
        }
        error?: string
    }
    const evidence: NonNullable<IncidentEventView['evidence']> = {}
    if (parsed.outcome?.metrics) evidence.metrics = parsed.outcome.metrics
    if (parsed.outcome?.components)
        evidence.components = parsed.outcome.components.map(component => ({
            name: component.name,
            status: component.status,
            ...(component.message !== undefined && {
                message: component.message,
            }),
        }))
    if (typeof parsed.error === 'string') evidence.error = parsed.error
    return Object.keys(evidence).length > 0 ? evidence : null
}

/**
 * Pins a note so it shows with the incident in lists, unpinning any other note of the
 * incident, or unpins it. Anyone with access can. Returns whether the note exists.
 */
export async function pinIncidentNote(
    db: D1Database,
    incidentId: string,
    noteId: number,
    pinned: boolean,
    at: number,
): Promise<boolean> {
    const exists = await db
        .prepare(
            'SELECT 1 AS ok FROM incident_notes WHERE id = ? AND incident_id = ?',
        )
        .bind(noteId, incidentId)
        .first<{ ok: number }>()
    if (!exists) return false
    if (!pinned) {
        await db
            .prepare('UPDATE incident_notes SET pinned_at = NULL WHERE id = ?')
            .bind(noteId)
            .run()
        return true
    }
    await db.batch([
        db
            .prepare(
                'UPDATE incident_notes SET pinned_at = NULL WHERE incident_id = ? AND id != ? AND pinned_at IS NOT NULL',
            )
            .bind(incidentId, noteId),
        db
            .prepare(
                'UPDATE incident_notes SET pinned_at = COALESCE(pinned_at, ?) WHERE id = ?',
            )
            .bind(at, noteId),
    ])
    return true
}

/** The incidents with these numbers that exist, in order of number. */
async function incidentsByNumber(
    monitoring: Monitoring,
    db: D1Database,
    numbers: number[],
) {
    if (numbers.length === 0) return []
    const { results } = await db
        .prepare(
            `SELECT ${INCIDENT_COLUMNS} FROM incidents WHERE number IN (SELECT value FROM json_each(?)) ORDER BY number`,
        )
        .bind(JSON.stringify(numbers))
        .all<IncidentRow>()
    return results.map(row => summarize(monitoring, row))
}

/** Other incidents whose notes mention this one, newest first. */
async function incidentsMentioning(
    monitoring: Monitoring,
    db: D1Database,
    id: string,
    number: number,
) {
    // LIKE narrows it down (`#12` also matches `#123`); the mention pattern decides.
    const { results } = await db
        .prepare(
            `SELECT DISTINCT incident_id, body FROM incident_notes
             WHERE incident_id != ? AND body LIKE ?`,
        )
        .bind(id, `%#${number}%`)
        .all<{ incident_id: string; body: string }>()
    const ids = [
        ...new Set(
            results
                .filter(note => mentionedNumbers(note.body).includes(number))
                .map(note => note.incident_id),
        ),
    ]
    if (ids.length === 0) return []
    const rows = await db
        .prepare(
            `SELECT ${INCIDENT_COLUMNS} FROM incidents WHERE id IN (SELECT value FROM json_each(?)) ORDER BY opened_at DESC`,
        )
        .bind(JSON.stringify(ids))
        .all<IncidentRow>()
    return rows.results.map(row => summarize(monitoring, row))
}
