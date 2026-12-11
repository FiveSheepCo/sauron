import {
    keepPreviousData,
    useInfiniteQuery,
    useMutation,
    useQuery,
    useQueryClient,
} from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import type { InferResponseType } from 'hono/client'
import { useState } from 'react'
import type { Area } from '../../shared/areas.ts'
import { splitMentions } from '../../shared/mentions.ts'
import { api, unwrap } from '../api.ts'
import { areaInfo, useOverview } from '../overview.ts'
import {
    incidentQuery,
    incidentsQuery,
    recentIncidentsQuery,
} from '../queries.ts'
import { ago, dateTime, duration, time, useNow } from '../time.ts'
import { PanelSkeleton } from './Skeleton.tsx'
import { StatusIcon } from './StatusIcon.tsx'

type IncidentPage = InferResponseType<typeof api.incidents.$get, 200>
type Summary = IncidentPage['incidents'][number]
type Detail = InferResponseType<(typeof api.incidents)[':id']['$get'], 200>
type Event = Detail['events'][number]
type Note = Detail['notes'][number]

/** A name in the middle of a sentence: lowercase, except acronyms such as "AI". */
function inSentence(name: string) {
    return name === name.toUpperCase() ? name : name.toLowerCase()
}

/** Links by number; an incident saved before numbers existed falls back to its ID. */
function incidentParam(incident: Summary) {
    return String(incident.number ?? incident.id)
}

/** "#12 " before an incident's title. */
function IncidentNumber({ incident }: { incident: Summary }) {
    if (incident.number === null) return null
    return (
        <>
            <span className="incident-number">#{incident.number}</span>{' '}
        </>
    )
}

/** What went wrong, in one line: the rule's title when it has one. */
function headline(incident: Summary) {
    return incident.ruleTitle ?? `${incident.checkName} failed`
}

function SeverityIcon({
    incident,
    size,
}: {
    incident: Summary
    size?: number
}) {
    if (incident.status === 'resolved')
        return <StatusIcon status="good" size={size} label="Resolved" />
    return (
        <StatusIcon
            status={incident.severity}
            size={size}
            label={`${SEVERITY_LABELS[incident.severity]}, open`}
        />
    )
}

const SEVERITY_LABELS: Record<Summary['severity'], string> = {
    critical: 'Critical',
    warning: 'Warning',
    notice: 'Notice',
}

function statusText(incident: Summary, now: number) {
    const severity = SEVERITY_LABELS[incident.severity]
    return incident.status === 'open'
        ? `${severity} · open for ${duration(now - incident.openedAt)}`
        : `${severity} · ${incident.resolvedBy ? 'resolved by hand' : 'resolved'} after ${duration((incident.resolvedAt ?? now) - incident.openedAt)}`
}

function IncidentItem({ incident, now }: { incident: Summary; now: number }) {
    return (
        <li className={`incident-row incident-row-${incident.status}`}>
            <SeverityIcon incident={incident} />
            <div className="incident-row-body">
                <Link
                    to="/incidents/$incidentId"
                    params={{ incidentId: incidentParam(incident) }}
                    className="incident-row-title"
                >
                    <IncidentNumber incident={incident} />
                    {incident.serviceName}: {headline(incident)}
                </Link>
                <p className="incident-row-message">{incident.lastMessage}</p>
                {incident.highlightedNote && (
                    <HighlightedNote note={incident.highlightedNote} />
                )}
                <p className="incident-row-meta">
                    {statusText(incident, now)} · opened{' '}
                    <time dateTime={new Date(incident.openedAt).toISOString()}>
                        {dateTime(incident.openedAt)}
                    </time>
                    {!incident.notified && ' · no alert sent'}
                    {incident.noteCount > 0 &&
                        ` · ${incident.noteCount} ${incident.noteCount === 1 ? 'note' : 'notes'}`}
                </p>
            </div>
        </li>
    )
}

/** The incident's pinned note, or its only note, so lists show what's going on. */
function HighlightedNote({
    note,
}: {
    note: NonNullable<Summary['highlightedNote']>
}) {
    return (
        <blockquote className="incident-row-note">
            <p className="incident-row-note-meta">
                {note.pinned ? 'Pinned note' : 'Note'} from{' '}
                <span title={note.author}>{authorName(note.author)}</span> ·{' '}
                <time dateTime={new Date(note.at).toISOString()}>
                    {dateTime(note.at)}
                </time>
            </p>
            <p className="incident-row-note-body">{note.body}</p>
        </blockquote>
    )
}

/** The latest few incidents, on the dashboard. */
export function RecentIncidents() {
    const now = useNow(60_000)
    const incidents = useQuery(recentIncidentsQuery)
    if (incidents.isPending) return <PanelSkeleton rows={3} />
    if (incidents.isError) return null

    return (
        <section className="panel" aria-labelledby="recent-incidents">
            <header className="panel-header">
                <h2 id="recent-incidents">Recent incidents</h2>
                <Link to="/incidents" className="panel-link">
                    All incidents
                </Link>
            </header>
            {incidents.data.incidents.length === 0 ? (
                <p className="panel-empty">No incidents yet.</p>
            ) : (
                <ul className="incident-list">
                    {incidents.data.incidents.map(incident => (
                        <IncidentItem
                            key={incident.id}
                            incident={incident}
                            now={now}
                        />
                    ))}
                </ul>
            )}
        </section>
    )
}

/** Every incident, or one area's, newest first, 50 at a time. */
export function IncidentList({ area }: { area?: Area | undefined }) {
    const now = useNow(60_000)
    // The areas to filter by come from the configuration, through the overview.
    const overview = useOverview()
    const areaName = area ? (areaInfo(overview.data, area)?.name ?? area) : null
    const incidents = useInfiniteQuery({
        ...incidentsQuery(area),
        // Switching the area keeps the last list on screen, dimmed, until the new one is in.
        placeholderData: keepPreviousData,
    })

    return (
        <>
            <nav className="filter" aria-label="Show incidents of">
                <Link
                    to="/incidents"
                    search={{}}
                    activeOptions={{ exact: true }}
                    className="filter-link"
                >
                    All
                </Link>
                {overview.data?.areas.map(({ id, name }) => (
                    <Link
                        key={id}
                        to="/incidents"
                        search={{ area: id }}
                        activeOptions={{ exact: true }}
                        className="filter-link"
                    >
                        {name}
                    </Link>
                ))}
            </nav>
            {incidents.isPending ? (
                <PanelSkeleton rows={5} />
            ) : incidents.isError ? (
                <p className="notice">
                    Couldn't load the incidents: {incidents.error.message}
                </p>
            ) : (
                <IncidentPanel
                    areaName={areaName}
                    pages={incidents.data.pages}
                    now={now}
                    hasMore={incidents.hasNextPage}
                    loadingMore={incidents.isFetchingNextPage}
                    onMore={() => incidents.fetchNextPage()}
                    stale={incidents.isPlaceholderData}
                />
            )}
        </>
    )
}

function IncidentPanel({
    areaName,
    pages,
    now,
    hasMore,
    loadingMore,
    onMore,
    stale,
}: {
    /** The area the list is filtered to, if any. */
    areaName: string | null
    pages: IncidentPage[]
    now: number
    hasMore: boolean
    loadingMore: boolean
    onMore: () => void
    /** Showing the previous filter's incidents while the new ones load. */
    stale: boolean
}) {
    const all = pages.flatMap(page => page.incidents)
    const openAll = all.filter(incident => incident.status === 'open')
    const open = openAll.filter(i => i.severity !== 'notice').length
    const notices = openAll.length - open

    return (
        <section
            className={`panel${stale ? ' stale' : ''}`}
            aria-labelledby="incidents-heading"
            aria-busy={stale}
        >
            <header className="panel-header">
                <h2 id="incidents-heading">
                    {areaName ? `${areaName} incidents` : 'Incidents'}
                </h2>
                <span className="panel-meta">
                    {open > 0 ? `${open} open` : 'None open'}
                    {notices > 0 &&
                        ` · ${notices} ${notices === 1 ? 'notice' : 'notices'}`}
                </span>
            </header>
            {all.length === 0 ? (
                <p className="panel-empty">
                    {areaName
                        ? `No ${inSentence(areaName)} incidents yet.`
                        : "No incidents yet. They appear here when a check's rule fires, and stay here after they're resolved."}
                </p>
            ) : (
                <ul className="incident-list">
                    {all.map(incident => (
                        <IncidentItem
                            key={incident.id}
                            incident={incident}
                            now={now}
                        />
                    ))}
                </ul>
            )}
            {hasMore && (
                <div className="panel-footer">
                    <button
                        type="button"
                        className="button"
                        onClick={onMore}
                        disabled={loadingMore}
                    >
                        {loadingMore ? 'Loading…' : 'Show older incidents'}
                    </button>
                </div>
            )}
        </section>
    )
}

const EVENT_LABELS: Record<Event['type'], string> = {
    opened: 'Opened',
    changed: 'Changed',
    notified: 'Alert sent',
    notify_failed: 'Alert failed',
    resolved: 'Resolved',
}

/** One incident: what failed, when, and everything that happened since. */
export function IncidentPage({ id }: { id: string }) {
    const now = useNow(30_000)
    const incident = useQuery(incidentQuery(id))

    if (incident.isPending) return <PanelSkeleton rows={4} />
    if (incident.isError)
        return (
            <div className="notice">
                <p>This incident doesn't exist.</p>
                <Link to="/incidents">All incidents</Link>
            </div>
        )
    const data = incident.data
    const end = data.resolvedAt ?? now

    return (
        <article className="panel incident-detail">
            <Link to="/incidents" className="back-link">
                ← All incidents
            </Link>
            <header className="incident-detail-header">
                <SeverityIcon incident={data} size={24} />
                <div>
                    <h2>
                        <IncidentNumber incident={data} />
                        {data.serviceName}: {headline(data)}
                    </h2>
                    <p className="incident-row-meta">{statusText(data, now)}</p>
                </div>
            </header>

            <dl className="facts">
                <div>
                    <dt>Check</dt>
                    <dd>{data.checkName}</dd>
                </div>
                <div>
                    <dt>Rule</dt>
                    <dd>
                        {data.ruleId}
                        {data.rule && <>: {data.rule}</>}
                    </dd>
                </div>
                <div>
                    <dt>Opened</dt>
                    <dd>{dateTime(data.openedAt)}</dd>
                </div>
                <div>
                    <dt>{data.resolvedAt ? 'Resolved' : 'Open for'}</dt>
                    <dd>
                        {data.resolvedAt
                            ? `${dateTime(data.resolvedAt)} (after ${duration(end - data.openedAt)})`
                            : `${duration(end - data.openedAt)} (since ${ago(data.openedAt, now)})`}
                    </dd>
                </div>
                <div className="facts-wide">
                    <dt>
                        {data.status === 'open'
                            ? 'Latest result'
                            : 'Last failure'}
                    </dt>
                    <dd>{data.lastMessage}</dd>
                </div>
                {data.resolvedBy && (
                    <div className="facts-wide">
                        <dt>
                            Resolved by hand by{' '}
                            <span title={data.resolvedBy}>
                                {authorName(data.resolvedBy)}
                            </span>
                        </dt>
                        <dd className="resolution">{data.resolution}</dd>
                        {data.held && (
                            <dd className="resolution-hold">
                                Its condition hadn't cleared yet. No new
                                incident opens for it until it clears and comes
                                back.
                            </dd>
                        )}
                    </div>
                )}
            </dl>

            {data.status === 'open' && <ResolveIncident incidentId={data.id} />}

            <Notes
                incidentId={data.id}
                notes={data.notes}
                linkable={
                    new Set(
                        [data, ...data.mentions].flatMap(incident =>
                            incident.number === null ? [] : [incident.number],
                        ),
                    )
                }
                now={now}
            />
            <RelatedIncidents
                mentions={data.mentions}
                mentionedBy={data.mentionedBy}
            />

            <h3 className="timeline-heading">Timeline</h3>
            <ol className="timeline">
                {data.events.map((event, i) => (
                    <TimelineEvent
                        // Events have no ID of their own; their order is fixed.
                        // biome-ignore lint/suspicious/noArrayIndexKey: append-only list
                        key={i}
                        event={event}
                        previous={data.events[i - 1]}
                    />
                ))}
            </ol>
        </article>
    )
}

/** The longest reason for resolving by hand the API accepts, in characters. */
const MAX_RESOLUTION_LENGTH = 2_000

/**
 * Resolves an open incident by hand, for a problem that isn't real or is already dealt with.
 * The reason is required: it's kept with the incident and sent with the resolved notice.
 */
function ResolveIncident({ incidentId }: { incidentId: string }) {
    const queryClient = useQueryClient()
    const [open, setOpen] = useState(false)
    const [reason, setReason] = useState('')
    const resolve = useMutation({
        mutationFn: (text: string) =>
            expectOk(
                api.incidents[':id'].resolve.$post({
                    param: { id: incidentId },
                    json: { reason: text },
                }),
            ),
        onSuccess: () => {
            setOpen(false)
            setReason('')
        },
        // Resolving changes this incident, the lists, and the statuses.
        onSettled: () =>
            Promise.all([
                queryClient.invalidateQueries({ queryKey: ['incident'] }),
                queryClient.invalidateQueries({ queryKey: ['incidents'] }),
                queryClient.invalidateQueries({ queryKey: ['overview'] }),
            ]),
    })

    if (!open)
        return (
            <div className="resolve">
                <button
                    type="button"
                    className="button"
                    onClick={() => setOpen(true)}
                >
                    Resolve…
                </button>
            </div>
        )

    const text = reason.trim()
    return (
        <form
            className="resolve resolve-form note-form"
            onSubmit={event => {
                event.preventDefault()
                if (text !== '' && !resolve.isPending) resolve.mutate(text)
            }}
        >
            <label htmlFor="resolve-reason" className="resolve-label">
                Why is it resolved?
            </label>
            <textarea
                id="resolve-reason"
                className="note-input"
                value={reason}
                onChange={event => setReason(event.target.value)}
                placeholder="Not a real problem, or what was done about it. Kept with the incident and sent to the team with the resolved notice. No secrets or user data."
                rows={3}
                maxLength={MAX_RESOLUTION_LENGTH}
                required
                // biome-ignore lint/a11y/noAutofocus: the form opens on request
                autoFocus
            />
            <div className="note-form-actions">
                {resolve.isError && (
                    <span className="run-now-error">
                        {resolve.error.message}
                    </span>
                )}
                <button
                    type="button"
                    className="button button-quiet"
                    onClick={() => {
                        setOpen(false)
                        resolve.reset()
                    }}
                >
                    Cancel
                </button>
                <button
                    type="submit"
                    className="button"
                    disabled={text === '' || resolve.isPending}
                >
                    {resolve.isPending ? 'Resolving…' : 'Resolve incident'}
                </button>
            </div>
        </form>
    )
}

/** The longest note the API accepts, in characters. */
const MAX_NOTE_LENGTH = 10_000

/** Shows "ada" for ada@example.com; the full address is in the tooltip. */
function authorName(email: string) {
    const name = email.split('@')[0] ?? email
    return name.charAt(0).toUpperCase() + name.slice(1)
}

async function expectOk(
    response: Promise<{
        ok: boolean
        status: number
        json(): Promise<unknown>
    }>,
) {
    const res = await response
    if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
            error?: string
        } | null
        throw new Error(
            body?.error ?? `Request failed with status ${res.status}`,
        )
    }
}

/**
 * The team's notes on an incident, open or resolved: a small thread, newest first, so whoever
 * checks back later knows what happened. Anyone can write; people can delete their own.
 */
function Notes({
    incidentId,
    notes,
    linkable,
    now,
}: {
    incidentId: string
    notes: Note[]
    /** Incident numbers that exist, so `#12` in a note links to incident 12. */
    linkable: Set<number>
    now: number
}) {
    const queryClient = useQueryClient()
    const [draft, setDraft] = useState('')
    // Resolved incidents aren't polled, so refresh right after every change.
    const refresh = () =>
        Promise.all([
            // The page may be cached by number and by ID, and mentions change other incidents.
            queryClient.invalidateQueries({ queryKey: ['incident'] }),
            queryClient.invalidateQueries({ queryKey: ['incidents'] }),
        ])

    const add = useMutation({
        mutationFn: (body: string) =>
            unwrap(
                api.incidents[':id'].notes.$post({
                    param: { id: incidentId },
                    json: { body },
                }),
            ),
        onSuccess: async () => {
            setDraft('')
            await refresh()
        },
    })
    const remove = useMutation({
        mutationFn: (noteId: number) =>
            expectOk(
                api.incidents[':id'].notes[':noteId'].$delete({
                    param: { id: incidentId, noteId: String(noteId) },
                }),
            ),
        onSettled: refresh,
    })
    const pin = useMutation({
        mutationFn: ({
            noteId,
            pinned,
        }: {
            noteId: number
            pinned: boolean
        }) => {
            const param = { id: incidentId, noteId: String(noteId) }
            const route = api.incidents[':id'].notes[':noteId'].pin
            return expectOk(
                pinned ? route.$put({ param }) : route.$delete({ param }),
            )
        },
        onSettled: refresh,
    })

    const body = draft.trim()
    return (
        <section className="notes" aria-labelledby="notes-heading">
            <h3 id="notes-heading" className="timeline-heading">
                Notes
            </h3>
            <form
                className="note-form"
                onSubmit={event => {
                    event.preventDefault()
                    if (body !== '' && !add.isPending) add.mutate(body)
                }}
            >
                <label htmlFor="note-body" className="visually-hidden">
                    Add a note
                </label>
                <textarea
                    id="note-body"
                    className="note-input"
                    value={draft}
                    onChange={event => setDraft(event.target.value)}
                    onKeyDown={event => {
                        // Cmd/Ctrl+Enter sends, like most chat boxes.
                        if (
                            event.key === 'Enter' &&
                            (event.metaKey || event.ctrlKey)
                        ) {
                            event.currentTarget.form?.requestSubmit()
                        }
                    }}
                    placeholder="What happened, what was done, what's next… #12 refers to incident 12. No secrets or user data."
                    rows={3}
                    maxLength={MAX_NOTE_LENGTH}
                />
                <div className="note-form-actions">
                    {add.isError && (
                        <span className="run-now-error">
                            {add.error.message}
                        </span>
                    )}
                    <button
                        type="submit"
                        className="button"
                        disabled={body === '' || add.isPending}
                    >
                        {add.isPending ? 'Adding…' : 'Add note'}
                    </button>
                </div>
            </form>
            {remove.isError && (
                <p className="run-now-error">
                    Couldn't delete the note: {remove.error.message}
                </p>
            )}
            {pin.isError && (
                <p className="run-now-error">
                    Couldn't pin the note: {pin.error.message}
                </p>
            )}
            {notes.length === 0 ? (
                <p className="notes-empty">
                    No notes yet. Write down what caused it and what was done,
                    for whoever looks at it later.
                </p>
            ) : (
                <ol className="note-list">
                    {notes.map(note => (
                        <li key={note.id} className="note">
                            <header className="note-header">
                                <span
                                    className="note-author"
                                    title={note.author}
                                >
                                    {authorName(note.author)}
                                </span>
                                <time
                                    className="note-time"
                                    dateTime={new Date(note.at).toISOString()}
                                >
                                    {dateTime(note.at)} · {ago(note.at, now)}
                                </time>
                                {note.pinned && (
                                    <span className="note-pinned">Pinned</span>
                                )}
                                <span className="note-actions">
                                    <button
                                        type="button"
                                        className="note-action"
                                        disabled={pin.isPending}
                                        onClick={() =>
                                            pin.mutate({
                                                noteId: note.id,
                                                pinned: !note.pinned,
                                            })
                                        }
                                    >
                                        {note.pinned ? 'Unpin' : 'Pin'}
                                    </button>
                                    {note.mine && (
                                        <button
                                            type="button"
                                            className="note-action"
                                            disabled={remove.isPending}
                                            onClick={() => {
                                                if (
                                                    window.confirm(
                                                        "Delete this note? This can't be undone.",
                                                    )
                                                )
                                                    remove.mutate(note.id)
                                            }}
                                        >
                                            Delete
                                        </button>
                                    )}
                                </span>
                            </header>
                            <p className="note-body">
                                <WithMentions
                                    text={note.body}
                                    linkable={linkable}
                                />
                            </p>
                        </li>
                    ))}
                </ol>
            )}
        </section>
    )
}

/** A note's text with `#12` linked to incident 12, when it exists. */
function WithMentions({
    text,
    linkable,
}: {
    text: string
    linkable: Set<number>
}) {
    return splitMentions(text).map((part, i) =>
        'number' in part && linkable.has(part.number) ? (
            <Link
                // biome-ignore lint/suspicious/noArrayIndexKey: parts of a fixed text
                key={i}
                to="/incidents/$incidentId"
                params={{ incidentId: String(part.number) }}
                className="mention"
            >
                {part.text}
            </Link>
        ) : (
            part.text
        ),
    )
}

/** Incidents this one's notes mention, and incidents whose notes mention it. */
function RelatedIncidents({
    mentions,
    mentionedBy,
}: {
    mentions: Summary[]
    mentionedBy: Summary[]
}) {
    if (mentions.length === 0 && mentionedBy.length === 0) return null
    const groups = [
        { label: 'Mentioned here', incidents: mentions },
        { label: 'Mentioned in', incidents: mentionedBy },
    ].filter(group => group.incidents.length > 0)
    return (
        <section className="related" aria-labelledby="related-heading">
            <h3 id="related-heading" className="timeline-heading">
                Related incidents
            </h3>
            {groups.map(group => (
                <div key={group.label} className="related-group">
                    <p className="related-label">{group.label}</p>
                    <ul className="related-list">
                        {group.incidents.map(incident => (
                            <li key={incident.id} className="related-item">
                                <SeverityIcon incident={incident} size={14} />
                                <Link
                                    to="/incidents/$incidentId"
                                    params={{
                                        incidentId: incidentParam(incident),
                                    }}
                                >
                                    <IncidentNumber incident={incident} />
                                    {incident.serviceName}: {headline(incident)}
                                </Link>
                                <span className="related-meta">
                                    {incident.status === 'open'
                                        ? 'open'
                                        : `resolved ${dateTime(incident.resolvedAt ?? incident.openedAt)}`}
                                </span>
                            </li>
                        ))}
                    </ul>
                </div>
            ))}
        </section>
    )
}

function TimelineEvent({
    event,
    previous,
}: {
    event: Event
    previous: Event | undefined
}) {
    const sameDay =
        previous &&
        new Date(previous.at).toDateString() ===
            new Date(event.at).toDateString()
    return (
        <li className={`timeline-event timeline-${event.type}`}>
            <time
                className="timeline-time"
                dateTime={new Date(event.at).toISOString()}
            >
                {sameDay ? time(event.at) : dateTime(event.at)}
            </time>
            <div className="timeline-body">
                <span className="timeline-type">
                    {EVENT_LABELS[event.type]}
                </span>
                <p className="timeline-message">{event.message}</p>
                {event.evidence && <Evidence evidence={event.evidence} />}
            </div>
        </li>
    )
}

function Evidence({ evidence }: { evidence: NonNullable<Event['evidence']> }) {
    const metrics = Object.entries(evidence.metrics ?? {})
    return (
        <div className="evidence">
            {evidence.error && (
                <p className="evidence-error">Error: {evidence.error}</p>
            )}
            {(metrics.length > 0 || evidence.components) && (
                <ul className="components">
                    {evidence.components?.map(component => (
                        <li
                            key={component.name}
                            className={`component ${component.status === 'fail' ? 'component-failed' : ''}`}
                        >
                            <StatusIcon
                                status={
                                    component.status === 'fail'
                                        ? 'critical'
                                        : 'good'
                                }
                                size={12}
                                label={
                                    component.status === 'fail'
                                        ? 'Failing'
                                        : 'Healthy'
                                }
                            />
                            <span className="component-name">
                                {component.name}
                            </span>
                            {component.message && (
                                <span className="component-detail">
                                    {component.message}
                                </span>
                            )}
                        </li>
                    ))}
                    {metrics.map(([name, value]) => (
                        <li key={name} className="component metric">
                            <span className="component-name">{name}</span>
                            <span className="component-detail">
                                {Number.isInteger(value)
                                    ? value.toLocaleString()
                                    : value.toLocaleString(undefined, {
                                          maximumFractionDigits: 3,
                                      })}
                            </span>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    )
}
