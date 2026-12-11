import { describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/worker/app.ts'
import { getIncident } from '../src/worker/incidents.ts'
import { monitoring } from './fixtures/monitoring.ts'
import { createTestD1 } from './helpers/d1.ts'

const LOCAL = 'http://localhost:5173'
const CHECK = 'billing/reachability'
// Requests to localhost get the dev identity, so these tests need no Access tokens.
const ada = createApp({ devIdentity: { email: 'ada@example.com' } }, monitoring)

type Sent = { subject: string; text: string; html: string; to: string[] }

function setup({ failSend = false } = {}) {
    const db = createTestD1()
    const incident = (
        id: string,
        number: number,
        status: 'open' | 'resolved',
        notified: boolean,
        [check, rule] = [CHECK, 'down'],
    ) =>
        db.query(
            `INSERT INTO incidents (id, number, check_key, service_id, rule_id, severity, status, opened_at, resolved_at, last_failure_at, last_message, last_notified_at)
             VALUES (?, ?, ?, 'billing', ?, 'critical', ?, 1000, ?, 1000, 'Expected HTTP 404, got 502', ?)`,
            id,
            number,
            check,
            rule,
            status,
            status === 'resolved' ? 2000 : null,
            notified ? 1000 : null,
        )
    incident('alerted', 1, 'open', true)
    incident('quiet', 2, 'open', false, [
        'billing/notification-errors',
        'failing',
    ])
    incident('done', 3, 'resolved', true)
    const sent: Sent[] = []
    const env = {
        DB: db,
        EMAIL: {
            send: (message: Sent) => {
                if (failSend)
                    return Promise.reject(
                        new Error('Email Sending unavailable'),
                    )
                sent.push(message)
                return Promise.resolve({ messageId: 'm' })
            },
        },
    } as unknown as Env
    return { db, env, sent }
}

function resolve(env: Env, ref: string, body: unknown) {
    return ada.request(
        `${LOCAL}/api/incidents/${ref}/resolve`,
        {
            method: 'POST',
            headers: { Origin: LOCAL, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        },
        env,
    )
}

describe('resolving an incident by hand', () => {
    it('requires a reason', async () => {
        const { db, env } = setup()
        for (const body of [{}, { reason: '   ' }, { reason: 42 }]) {
            const res = await resolve(env, 'alerted', body)
            expect(res.status).toBe(400)
            expect(await res.json()).toEqual({
                error: 'Say why the incident is resolved',
            })
        }
        expect(
            (await resolve(env, 'alerted', { reason: 'x'.repeat(2_001) }))
                .status,
        ).toBe(400)
        expect(
            db.query("SELECT status FROM incidents WHERE id = 'alerted'"),
        ).toEqual([{ status: 'open' }])
    })

    it('records who resolved it and why, holds it, and sends the resolved notice', async () => {
        const { db, env, sent } = setup()
        const res = await resolve(env, '1', {
            reason: '  Old test mail, not a real problem.  ',
            // Ignored: the person is always the signed-in identity.
            by: 'someone@else.example',
        })
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ notified: true })

        expect(
            db.query(
                "SELECT status, resolved_by, resolution, held, pending_notification FROM incidents WHERE id = 'alerted'",
            ),
        ).toEqual([
            {
                status: 'resolved',
                resolved_by: 'ada@example.com',
                resolution: 'Old test mail, not a real problem.',
                held: 1,
                pending_notification: null,
            },
        ])

        const detail = await getIncident(monitoring, db, '1')
        expect(detail).toMatchObject({
            status: 'resolved',
            resolvedBy: 'ada@example.com',
            resolution: 'Old test mail, not a real problem.',
            held: true,
        })
        expect(
            detail?.events.map(event => [event.type, event.message]),
        ).toEqual([
            [
                'resolved',
                'Resolved by hand by ada@example.com: Old test mail, not a real problem.',
            ],
            ['notified', 'Sent the resolved notification'],
        ])

        expect(sent).toHaveLength(1)
        expect(sent[0]?.subject).toMatch(
            /^\[RESOLVED #1\] .*, resolved by hand$/,
        )
        expect(sent[0]?.text).toContain('Resolved by: ada@example.com')
        expect(sent[0]?.text).toContain(
            'Reason: Old test mail, not a real problem.',
        )
    })

    it('escapes the reason in the email', async () => {
        const { env, sent } = setup()
        await resolve(env, 'alerted', { reason: '<b>not</b> real' })
        expect(sent[0]?.html).toContain('&lt;b&gt;not&lt;/b&gt; real')
        expect(sent[0]?.html).not.toContain('<b>not</b>')
    })

    it('sends nothing for an incident that never alerted', async () => {
        const { db, env, sent } = setup()
        const res = await resolve(env, 'quiet', { reason: 'Known flake' })
        expect(await res.json()).toEqual({ notified: null })
        expect(sent).toEqual([])
        expect(
            db.query(
                "SELECT pending_notification, last_notified_at FROM incidents WHERE id = 'quiet'",
            ),
        ).toEqual([{ pending_notification: null, last_notified_at: null }])
    })

    it('leaves the notice pending for the next run when sending fails', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {})
        const { db, env } = setup({ failSend: true })
        const res = await resolve(env, 'alerted', { reason: 'Not real' })
        expect(await res.json()).toEqual({ notified: false })
        expect(
            db.query(
                "SELECT status, pending_notification FROM incidents WHERE id = 'alerted'",
            ),
        ).toEqual([{ status: 'resolved', pending_notification: 'resolved' }])
        expect(
            db.query(
                "SELECT type FROM incident_events WHERE incident_id = 'alerted' ORDER BY id",
            ),
        ).toEqual([{ type: 'resolved' }, { type: 'notify_failed' }])
    })

    it('refuses incidents that are already resolved or don’t exist', async () => {
        const { env } = setup()
        expect((await resolve(env, 'done', { reason: 'Again' })).status).toBe(
            409,
        )
        expect((await resolve(env, '99', { reason: 'Nope' })).status).toBe(404)
        expect((await resolve(env, 'alerted', { reason: 'Once' })).status).toBe(
            200,
        )
        expect(
            (await resolve(env, 'alerted', { reason: 'Twice' })).status,
        ).toBe(409)
    })

    it('refuses requests from other sites', async () => {
        const { db, env } = setup()
        // A cross-site form post: the kind of request a browser sends without asking first.
        const res = await ada.request(
            `${LOCAL}/api/incidents/alerted/resolve`,
            {
                method: 'POST',
                headers: {
                    Origin: 'https://evil.example',
                    'Content-Type': 'text/plain',
                },
                body: '{"reason":"x"}',
            },
            env,
        )
        expect(res.status).toBe(403)
        expect(
            db.query("SELECT status FROM incidents WHERE id = 'alerted'"),
        ).toEqual([{ status: 'open' }])
    })
})
