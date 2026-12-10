import {
    createLocalJWKSet,
    exportJWK,
    generateKeyPair,
    type JWK,
    SignJWT,
} from 'jose'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { AccessKeySource } from '../src/worker/access.ts'
import { createApp } from '../src/worker/app.ts'

const TEAM_DOMAIN = 'example.cloudflareaccess.com'
const AUD = 'test-audience-tag'
const BASE_URL = 'https://sauron.example.com'

type KeyPair = Awaited<ReturnType<typeof generateKeyPair>>

let accessKeys: KeyPair
let otherKeys: KeyPair
let keys: AccessKeySource

beforeAll(async () => {
    accessKeys = await generateKeyPair('RS256')
    otherKeys = await generateKeyPair('RS256')
    const jwk: JWK = {
        ...(await exportJWK(accessKeys.publicKey)),
        kid: 'access',
        alg: 'RS256',
    }
    const keySet = createLocalJWKSet({ keys: [jwk] })
    keys = teamDomain => {
        expect(teamDomain).toBe(TEAM_DOMAIN)
        return keySet
    }
})

function env(overrides: Partial<Env> = {}) {
    return {
        ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
        ACCESS_AUD: AUD,
        ...overrides,
    } as unknown as Env
}

type TokenOptions = {
    email?: string | null
    audience?: string
    issuer?: string
    expiresIn?: string
    signWith?: KeyPair
}

function token({
    email = 'ada@example.com',
    audience = AUD,
    issuer = `https://${TEAM_DOMAIN}`,
    expiresIn = '5m',
    signWith = accessKeys,
}: TokenOptions = {}) {
    return new SignJWT(email === null ? {} : { email })
        .setProtectedHeader({ alg: 'RS256', kid: 'access' })
        .setIssuer(issuer)
        .setAudience(audience)
        .setIssuedAt()
        .setExpirationTime(expiresIn)
        .sign(signWith.privateKey)
}

function request(
    app: ReturnType<typeof createApp>,
    jwt?: string,
    url = `${BASE_URL}/api/me`,
    bindings = env(),
) {
    const headers = jwt ? { 'Cf-Access-Jwt-Assertion': jwt } : undefined
    return app.request(url, { headers }, bindings)
}

describe('Access token check on /api', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})

    it('accepts a valid token and exposes the email', async () => {
        const res = await request(createApp({ keys }), await token())
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ email: 'ada@example.com' })
    })

    it('rejects a request without a token', async () => {
        const res = await request(createApp({ keys }))
        expect(res.status).toBe(401)
    })

    it('rejects a token for another Access application', async () => {
        const res = await request(
            createApp({ keys }),
            await token({ audience: 'another-app' }),
        )
        expect(res.status).toBe(401)
    })

    it('rejects a token from another issuer', async () => {
        const res = await request(
            createApp({ keys }),
            await token({ issuer: 'https://evil.cloudflareaccess.com' }),
        )
        expect(res.status).toBe(401)
    })

    it('rejects an expired token', async () => {
        const res = await request(
            createApp({ keys }),
            await token({ expiresIn: '-1m' }),
        )
        expect(res.status).toBe(401)
    })

    it('rejects a token signed with a different key', async () => {
        const res = await request(
            createApp({ keys }),
            await token({ signWith: otherKeys }),
        )
        expect(res.status).toBe(401)
    })

    it('rejects a token without an email', async () => {
        const res = await request(
            createApp({ keys }),
            await token({ email: null }),
        )
        expect(res.status).toBe(401)
    })

    it('rejects garbage', async () => {
        const res = await request(createApp({ keys }), 'not-a-jwt')
        expect(res.status).toBe(401)
    })

    it('fails closed when Access is not configured', async () => {
        const res = await request(
            createApp({ keys }),
            await token(),
            undefined,
            env({ ACCESS_AUD: '' as never }),
        )
        expect(res.status).toBe(500)
    })

    it('protects unknown API paths too', async () => {
        const res = await request(
            createApp({ keys }),
            undefined,
            `${BASE_URL}/api/does-not-exist`,
        )
        expect(res.status).toBe(401)
    })
})

describe('local development identity', () => {
    const devIdentity = { email: 'dev@localhost' }

    it('is used for requests to localhost', async () => {
        const res = await request(
            createApp({ keys, devIdentity }),
            undefined,
            'http://localhost:5173/api/me',
        )
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual(devIdentity)
    })

    it('is ignored for any other host, even when configured', async () => {
        const res = await request(
            createApp({ keys, devIdentity }),
            undefined,
            `${BASE_URL}/api/me`,
        )
        expect(res.status).toBe(401)
    })
})
