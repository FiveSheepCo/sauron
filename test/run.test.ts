import { describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/worker/app.ts'
import { handleRunRequests } from '../src/worker/runs.ts'

const LOCAL = 'http://localhost:5173'
// Requests to localhost get this identity, so these tests don't need Access tokens.
const app = createApp({ devIdentity: { email: 'dev@localhost' } })

function bindings() {
    const sent: unknown[] = []
    const env = {
        RUNS: {
            sendBatch: (messages: { body: unknown }[]) => {
                sent.push(...messages.map(message => message.body))
                return Promise.resolve()
            },
        },
    } as unknown as Env
    return { env, sent }
}

describe('POST /api/run', () => {
    it('queues every schedule by default, recording who asked', async () => {
        const { env, sent } = bindings()
        const res = await app.request(
            `${LOCAL}/api/run`,
            { method: 'POST', headers: { Origin: LOCAL } },
            env,
        )
        expect(res.status).toBe(202)
        expect(sent).toEqual(
            ['1m', '5m', '1h', '1d'].map(schedule => ({
                schedule,
                requestedBy: 'dev@localhost',
                requestedAt: expect.any(Number),
            })),
        )
    })

    it('queues only the requested schedules, and rejects unknown ones', async () => {
        const { env, sent } = bindings()
        const ok = await app.request(
            `${LOCAL}/api/run`,
            {
                method: 'POST',
                headers: { Origin: LOCAL, 'Content-Type': 'application/json' },
                body: JSON.stringify({ schedules: ['1d'] }),
            },
            env,
        )
        expect(ok.status).toBe(202)
        expect(sent).toMatchObject([{ schedule: '1d' }])

        const bad = await app.request(
            `${LOCAL}/api/run`,
            {
                method: 'POST',
                headers: { Origin: LOCAL, 'Content-Type': 'application/json' },
                body: JSON.stringify({ schedules: ['1w'] }),
            },
            env,
        )
        expect(bad.status).toBe(400)
    })

    it('rejects cross-site form posts', async () => {
        const { env, sent } = bindings()
        const res = await app.request(
            `${LOCAL}/api/run`,
            {
                method: 'POST',
                headers: {
                    Origin: 'https://evil.example',
                    'Content-Type': 'text/plain',
                },
                body: '{}',
            },
            env,
        )
        expect(res.status).toBe(403)
        expect(sent).toEqual([])
    })
})

describe('run queue consumer', () => {
    it('acknowledges invalid messages without running anything', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {})
        const ack = vi.fn()
        await handleRunRequests(
            {
                messages: [{ body: { schedule: 'nope' }, ack }],
            } as unknown as MessageBatch<unknown>,
            {} as Env,
        )
        expect(ack).toHaveBeenCalledOnce()
    })
})
