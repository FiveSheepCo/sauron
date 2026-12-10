import { hc } from 'hono/client'
import type { AppType } from '../worker/app.ts'

/** Typed client for the Worker's API. Request and response types come from the Hono routes. */
export const api = hc<AppType>('/').api

/** Throws on non-2xx responses so TanStack Query treats them as errors. */
export async function unwrap<T>(
    response: Promise<{ ok: boolean; status: number; json(): Promise<T> }>,
) {
    const res = await response
    if (!res.ok) {
        throw new Error(`Request failed with status ${res.status}`)
    }
    return res.json()
}
