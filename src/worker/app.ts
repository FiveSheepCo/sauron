import { Hono } from 'hono'
import { csrf } from 'hono/csrf'
import { HTTPException } from 'hono/http-exception'
import { validator } from 'hono/validator'
import { monitoring as defaultMonitoring } from '../../sauron.config.ts'
import {
    type AccessOptions,
    type AccessVariables,
    requireAccess,
} from './access.ts'
import { buildCosts } from './costs.ts'
import { buildHistory, isHistoryRange } from './history.ts'
import {
    addIncidentNote,
    deleteIncidentNote,
    getIncident,
    listIncidents,
    MAX_NOTE_LENGTH,
    MAX_RESOLUTION_LENGTH,
    pinIncidentNote,
    resolveIncident,
} from './incidents.ts'
import type { Monitoring } from './monitoring/config.ts'
import { createNotifier } from './monitoring/notify/index.ts'
import { SCHEDULE_NAMES } from './monitoring/schedules.ts'
import { D1Store } from './monitoring/store.ts'
import { buildOverview } from './overview.ts'
import { isSchedule, type RunRequest } from './runs.ts'

/** Builds the Worker's HTTP app. Everything it serves lives under /api and requires Access. */
export function createApp(
    accessOptions: AccessOptions = {},
    monitoring: Monitoring = defaultMonitoring,
) {
    const api = new Hono<{ Bindings: Env; Variables: AccessVariables }>()
        .use(requireAccess(accessOptions))
        // State-changing requests must come from Sauron's own pages, so another site can't
        // trigger them with a signed-in user's Access cookie.
        .use(csrf())
        .get('/me', c => c.json({ email: c.get('identity').email }))
        /**
         * Queues a manual run of the given schedules (all of them by default). The runs happen
         * in the queue consumer, which has time for long runs; poll /overview for results.
         */
        .post('/run', async c => {
            const body = (await c.req.json().catch(() => ({}))) as {
                schedules?: unknown
            }
            const requested = Array.isArray(body.schedules)
                ? body.schedules
                : SCHEDULE_NAMES
            if (requested.length === 0 || !requested.every(isSchedule)) {
                throw new HTTPException(400, { message: 'Unknown schedule' })
            }
            const requestedAt = Date.now()
            const requestedBy = c.get('identity').email
            await c.env.RUNS.sendBatch(
                requested.map(schedule => ({
                    body: {
                        schedule,
                        requestedBy,
                        requestedAt,
                    } satisfies RunRequest,
                })),
            )
            return c.json({ queued: requested, requestedAt }, 202)
        })
        .get('/costs', async c =>
            c.json(await buildCosts(monitoring, c.env.DB)),
        )
        /** Runs and failures per check and hour (24h) or day (30d, 90d), for uptime bars. */
        .get('/history', async c => {
            const range = c.req.query('range') ?? '24h'
            if (!isHistoryRange(range)) {
                throw new HTTPException(400, { message: 'Unknown range' })
            }
            return c.json(
                await buildHistory(monitoring, c.env.DB, range, Date.now()),
            )
        })
        /**
         * Incidents, newest first; `before` (an `openedAt`) pages back through older ones, and
         * `area` keeps only that dashboard area's.
         */
        .get('/incidents', async c => {
            const before = Number(c.req.query('before'))
            const limit = Number(c.req.query('limit') ?? 50)
            const area = c.req.query('area')
            if (
                area !== undefined &&
                !monitoring.areas.some(entry => entry.id === area)
            ) {
                throw new HTTPException(400, { message: 'Unknown area' })
            }
            return c.json(
                await listIncidents(monitoring, c.env.DB, {
                    limit:
                        Number.isInteger(limit) && limit > 0
                            ? Math.min(limit, 200)
                            : 50,
                    ...(Number.isFinite(before) && before > 0 && { before }),
                    ...(area && { area }),
                }),
            )
        })
        .get('/incidents/:id', async c => {
            const incident = await getIncident(
                monitoring,
                c.env.DB,
                c.req.param('id'),
                c.get('identity').email,
            )
            if (!incident) {
                throw new HTTPException(404, { message: 'No such incident' })
            }
            return c.json(incident)
        })
        /**
         * Resolves an open incident by hand. A reason is required and kept; the person is the
         * signed-in Access identity. 409 when it's already resolved.
         */
        .post(
            '/incidents/:id/resolve',
            validator('json', value => {
                const reason =
                    typeof value?.reason === 'string' ? value.reason.trim() : ''
                if (reason === '') {
                    throw new HTTPException(400, {
                        message: 'Say why the incident is resolved',
                    })
                }
                if (reason.length > MAX_RESOLUTION_LENGTH) {
                    throw new HTTPException(400, {
                        message: `The reason can be at most ${MAX_RESOLUTION_LENGTH.toLocaleString('en')} characters`,
                    })
                }
                return { reason }
            }),
            async c => {
                const result = await resolveIncident(
                    monitoring,
                    c.env.DB,
                    createNotifier(c.env, monitoring.config.notify),
                    c.req.param('id'),
                    {
                        by: c.get('identity').email,
                        reason: c.req.valid('json').reason,
                        at: Date.now(),
                    },
                )
                if (result.status === 'not-found') {
                    throw new HTTPException(404, {
                        message: 'No such incident',
                    })
                }
                if (result.status === 'already-resolved') {
                    throw new HTTPException(409, {
                        message: 'The incident is already resolved',
                    })
                }
                return c.json({ notified: result.notified })
            },
        )
        /**
         * Adds a note to an incident's thread, open or resolved. The author is the signed-in
         * person; notes never change a status and never go into alerts.
         */
        .post(
            '/incidents/:id/notes',
            validator('json', value => {
                const body =
                    typeof value?.body === 'string' ? value.body.trim() : ''
                if (body === '') {
                    throw new HTTPException(400, {
                        message: 'The note is empty',
                    })
                }
                if (body.length > MAX_NOTE_LENGTH) {
                    throw new HTTPException(400, {
                        message: `Notes can be at most ${MAX_NOTE_LENGTH.toLocaleString('en')} characters`,
                    })
                }
                return { body }
            }),
            async c => {
                const note = await addIncidentNote(
                    c.env.DB,
                    c.req.param('id'),
                    {
                        author: c.get('identity').email,
                        body: c.req.valid('json').body,
                        at: Date.now(),
                    },
                )
                if (!note) {
                    throw new HTTPException(404, {
                        message: 'No such incident',
                    })
                }
                return c.json(note, 201)
            },
        )
        /**
         * Pins a note (anyone can), so it shows with the incident in lists; pinning another
         * note of the incident unpins the previous one.
         */
        .put('/incidents/:id/notes/:noteId/pin', async c =>
            pinNote(c.env.DB, c.req.param('id'), c.req.param('noteId'), true),
        )
        .delete('/incidents/:id/notes/:noteId/pin', async c =>
            pinNote(c.env.DB, c.req.param('id'), c.req.param('noteId'), false),
        )
        /** Deletes a note; only its author can. */
        .delete('/incidents/:id/notes/:noteId', async c => {
            const noteId = Number(c.req.param('noteId'))
            const deleted =
                Number.isSafeInteger(noteId) &&
                (await deleteIncidentNote(
                    c.env.DB,
                    c.req.param('id'),
                    noteId,
                    c.get('identity').email,
                ))
            if (!deleted) {
                throw new HTTPException(404, {
                    message: 'No such note of yours',
                })
            }
            return c.body(null, 204)
        })
        .get('/overview', async c =>
            c.json(await buildOverview(monitoring, new D1Store(c.env.DB))),
        )
        .get('/status', async c => {
            const row = await c.env.DB.prepare('SELECT 1 AS ok').first<{
                ok: number
            }>()
            return c.json({
                database: row?.ok === 1 ? ('ok' as const) : ('error' as const),
                checkedAt: new Date().toISOString(),
            })
        })

    return new Hono<{ Bindings: Env }>()
        .route('/api', api)
        .notFound(c => c.json({ error: 'Not Found' }, 404))
        .onError((error, c) => {
            if (error instanceof HTTPException) {
                return c.json({ error: error.message }, error.status)
            }
            console.error('Unhandled error', error)
            return c.json({ error: 'Internal Server Error' }, 500)
        })
}

async function pinNote(
    db: D1Database,
    incidentId: string,
    noteIdParam: string,
    pinned: boolean,
) {
    const noteId = Number(noteIdParam)
    const found =
        Number.isSafeInteger(noteId) &&
        (await pinIncidentNote(db, incidentId, noteId, pinned, Date.now()))
    if (!found) {
        throw new HTTPException(404, { message: 'No such note' })
    }
    return new Response(null, { status: 204 })
}

/** The API's type, shared with the React app's typed client. */
export type AppType = ReturnType<typeof createApp>
