import { describe, expect, it } from 'vitest'
import { createApp } from '../src/worker/app.ts'
import { getIncident, listIncidents } from '../src/worker/incidents.ts'
import { monitoring } from './fixtures/monitoring.ts'
import { createTestD1 } from './helpers/d1.ts'

const LOCAL = 'http://localhost:5173'
const CHECK = 'billing/reachability'
// Requests to localhost get the dev identity, so these tests need no Access tokens.
const ada = createApp({ devIdentity: { email: 'ada@example.com' } }, monitoring)
const grace = createApp(
    { devIdentity: { email: 'grace@example.com' } },
    monitoring,
)

function setup() {
    const db = createTestD1()
    const incident = (
        id: string,
        number: number,
        status: 'open' | 'resolved',
    ) =>
        db.query(
            `INSERT INTO incidents (id, number, check_key, service_id, rule_id, severity, status, opened_at, resolved_at, last_failure_at, last_message)
             VALUES (?, ?, ?, 'billing', 'down', 'critical', ?, ?, ?, 1000, 'Expected HTTP 404, got 502')`,
            id,
            number,
            CHECK,
            status,
            1000 + number,
            status === 'resolved' ? 2000 : null,
        )
    incident('resolved-one', 1, 'resolved')
    incident('open-one', 2, 'open')
    incident('other', 12, 'resolved')
    const env = { DB: db } as unknown as Env
    return { db, env }
}

function post(
    app: typeof ada,
    env: Env,
    incidentId: string,
    body: unknown,
    origin = LOCAL,
) {
    return app.request(
        `${LOCAL}/api/incidents/${incidentId}/notes`,
        {
            method: 'POST',
            headers: { Origin: origin, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        },
        env,
    )
}

function pin(
    app: typeof ada,
    env: Env,
    incidentId: string,
    id: number,
    pinned = true,
) {
    return app.request(
        `${LOCAL}/api/incidents/${incidentId}/notes/${id}/pin`,
        { method: pinned ? 'PUT' : 'DELETE', headers: { Origin: LOCAL } },
        env,
    )
}

async function noteId(res: Response) {
    return ((await res.json()) as { id: number }).id
}

function remove(app: typeof ada, env: Env, incidentId: string, id: number) {
    return app.request(
        `${LOCAL}/api/incidents/${incidentId}/notes/${id}`,
        { method: 'DELETE', headers: { Origin: LOCAL } },
        env,
    )
}

describe('incident notes', () => {
    it('lets everyone add notes to open and resolved incidents, newest first, by who wrote them', async () => {
        const { db, env } = setup()
        const first = await post(ada, env, 'resolved-one', {
            body: '  Payments DB was migrated; fixed by redeploying.  ',
            // Ignored: the author is always the signed-in person.
            author: 'someone@else.example',
        })
        expect(first.status).toBe(201)
        const reply = await post(grace, env, 'resolved-one', {
            body: 'Added a check for this.\nSee the runbook.',
        })
        expect(reply.status).toBe(201)
        expect(
            (await post(grace, env, 'open-one', { body: 'Looking' })).status,
        ).toBe(201)

        const incident = await getIncident(
            monitoring,
            db,
            'resolved-one',
            'ada@example.com',
        )
        expect(incident?.notes).toEqual([
            {
                id: expect.any(Number),
                author: 'grace@example.com',
                body: 'Added a check for this.\nSee the runbook.',
                at: expect.any(Number),
                pinned: false,
                mine: false,
            },
            {
                id: expect.any(Number),
                author: 'ada@example.com',
                body: 'Payments DB was migrated; fixed by redeploying.',
                at: expect.any(Number),
                pinned: false,
                mine: true,
            },
        ])
        const list = await listIncidents(monitoring, db)
        expect(list.incidents.map(i => [i.id, i.noteCount])).toEqual(
            expect.arrayContaining([
                ['resolved-one', 2],
                ['open-one', 1],
            ]),
        )
    })

    it('returns notes from the API, marking the viewer’s own', async () => {
        const { env } = setup()
        await post(grace, env, 'open-one', { body: 'On it' })
        const res = await ada.request(
            `${LOCAL}/api/incidents/open-one`,
            {},
            env,
        )
        const body = (await res.json()) as { notes: { mine: boolean }[] }
        expect(body.notes).toMatchObject([{ mine: false }])
    })

    it('rejects empty and oversized notes, and unknown incidents', async () => {
        const { env } = setup()
        expect((await post(ada, env, 'open-one', { body: '   ' })).status).toBe(
            400,
        )
        expect((await post(ada, env, 'open-one', {})).status).toBe(400)
        expect(
            (await post(ada, env, 'open-one', { body: 'x'.repeat(10_001) }))
                .status,
        ).toBe(400)
        expect((await post(ada, env, 'missing', { body: 'Hi' })).status).toBe(
            404,
        )
    })

    it('rejects cross-site posts', async () => {
        const { db, env } = setup()
        const res = await ada.request(
            `${LOCAL}/api/incidents/open-one/notes`,
            {
                method: 'POST',
                headers: {
                    Origin: 'https://evil.example',
                    'Content-Type': 'text/plain',
                },
                body: '{"body":"x"}',
            },
            env,
        )
        expect(res.status).toBe(403)
        expect(db.query('SELECT * FROM incident_notes')).toEqual([])
    })

    it('lets only the author delete a note', async () => {
        const { db, env } = setup()
        const { id } = (await (
            await post(ada, env, 'open-one', { body: 'Mine' })
        ).json()) as { id: number }

        expect((await remove(grace, env, 'open-one', id)).status).toBe(404)
        // The note's ID under another incident doesn't match either.
        expect((await remove(ada, env, 'resolved-one', id)).status).toBe(404)
        expect(db.query('SELECT id FROM incident_notes')).toHaveLength(1)

        expect((await remove(ada, env, 'open-one', id)).status).toBe(204)
        expect(db.query('SELECT id FROM incident_notes')).toEqual([])
    })

    it('shows the only note, or the pinned one, with the incident in lists', async () => {
        const { db, env } = setup()
        const highlighted = async (id: string) =>
            (await listIncidents(monitoring, db)).incidents.find(
                incident => incident.id === id,
            )?.highlightedNote
        expect(await highlighted('open-one')).toBeNull()

        const first = await noteId(
            await post(ada, env, 'open-one', { body: 'Looking into it' }),
        )
        expect(await highlighted('open-one')).toEqual({
            id: first,
            author: 'ada@example.com',
            body: 'Looking into it',
            at: expect.any(Number),
            pinned: false,
        })

        // With two notes and no pin, lists show none.
        const second = await noteId(
            await post(grace, env, 'open-one', {
                body: 'Caused by the deploy',
            }),
        )
        expect(await highlighted('open-one')).toBeNull()

        // Anyone can pin, and pinning another note replaces the pin.
        expect((await pin(grace, env, 'open-one', first)).status).toBe(204)
        expect(await highlighted('open-one')).toMatchObject({
            id: first,
            pinned: true,
        })
        expect((await pin(ada, env, 'open-one', second)).status).toBe(204)
        expect(await highlighted('open-one')).toMatchObject({
            id: second,
            pinned: true,
        })
        const detail = await getIncident(monitoring, db, 'open-one')
        expect(detail?.notes.map(n => [n.id, n.pinned])).toEqual([
            [second, true],
            [first, false],
        ])
        expect(detail?.highlightedNote).toMatchObject({ id: second })

        expect((await pin(ada, env, 'open-one', second, false)).status).toBe(
            204,
        )
        expect(await highlighted('open-one')).toBeNull()
        // Deleting the other note leaves one, which lists show again.
        await remove(ada, env, 'open-one', first)
        expect(await highlighted('open-one')).toMatchObject({
            id: second,
            pinned: false,
        })
    })

    it('pins only notes of that incident', async () => {
        const { env } = setup()
        const id = await noteId(await post(ada, env, 'open-one', { body: 'x' }))
        expect((await pin(ada, env, 'resolved-one', id)).status).toBe(404)
        expect((await pin(ada, env, 'open-one', 999)).status).toBe(404)
        expect((await pin(ada, env, 'open-one', Number.NaN)).status).toBe(404)
    })

    it('finds an incident by number as well as by ID', async () => {
        const { db } = setup()
        expect((await getIncident(monitoring, db, '2'))?.id).toBe('open-one')
        expect((await getIncident(monitoring, db, 'open-one'))?.number).toBe(2)
        expect(await getIncident(monitoring, db, '99')).toBeNull()
    })

    it('lists the incidents a note mentions, and the ones mentioning it', async () => {
        const { db, env } = setup()
        await post(ada, env, 'open-one', {
            body: 'Same as #1 and #12, not #123, page#1, or #2 itself. Again: #1',
        })
        await post(grace, env, 'other', { body: 'Followed up in #2' })

        const open = await getIncident(monitoring, db, 'open-one')
        expect(open?.mentions.map(i => i.number)).toEqual([1, 12])
        expect(open?.mentionedBy.map(i => i.number)).toEqual([12])

        const first = await getIncident(monitoring, db, 'resolved-one')
        expect(first?.mentions).toEqual([])
        expect(first?.mentionedBy.map(i => i.number)).toEqual([2])
        // #12 isn't mentioned by "#123".
        expect(
            (await getIncident(monitoring, db, 'other'))?.mentionedBy.map(
                i => i.number,
            ),
        ).toEqual([2])
    })
})
