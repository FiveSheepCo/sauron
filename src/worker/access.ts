import { createMiddleware } from 'hono/factory'
import { HTTPException } from 'hono/http-exception'
import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from 'jose'

/** The signed-in person, taken from a verified Cloudflare Access token. */
export type AccessIdentity = {
    email: string
}

/** Returns the key set that verifies tokens issued by an Access team domain. */
export type AccessKeySource = (teamDomain: string) => JWTVerifyGetKey

export type AccessOptions = {
    /** Where to get Access's signing keys. Defaults to the team's certs endpoint; tests replace it. */
    keys?: AccessKeySource
    /**
     * Identity to use instead of a token, for local development only. It is ignored unless
     * the request was made to localhost, so it can't take effect on the deployed Worker.
     */
    devIdentity?: AccessIdentity
}

export type AccessVariables = {
    identity: AccessIdentity
}

const remoteKeySets = new Map<string, JWTVerifyGetKey>()

/** Fetches (and caches) the public keys Access signs its tokens with. */
const remoteKeys: AccessKeySource = teamDomain => {
    let keySet = remoteKeySets.get(teamDomain)
    if (!keySet) {
        keySet = createRemoteJWKSet(
            new URL(`https://${teamDomain}/cdn-cgi/access/certs`),
        )
        remoteKeySets.set(teamDomain, keySet)
    }
    return keySet
}

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * Requires a valid Cloudflare Access token on every request.
 *
 * Access already blocks unauthenticated requests before they reach the Worker. This check
 * makes sure that a missing or misconfigured Access policy still can't expose any data:
 * the token's signature, issuer, audience, and expiry are all verified.
 */
export function requireAccess(options: AccessOptions = {}) {
    const keys = options.keys ?? remoteKeys

    return createMiddleware<{ Bindings: Env; Variables: AccessVariables }>(
        async (c, next) => {
            if (
                options.devIdentity &&
                LOCAL_HOSTNAMES.has(new URL(c.req.url).hostname)
            ) {
                c.set('identity', options.devIdentity)
                return next()
            }

            const teamDomain = c.env.ACCESS_TEAM_DOMAIN
            const audience = c.env.ACCESS_AUD
            if (!teamDomain || !audience) {
                // Fail closed: without configuration there is nothing to verify against.
                console.error(
                    'Cloudflare Access is not configured (ACCESS_TEAM_DOMAIN / ACCESS_AUD)',
                )
                throw new HTTPException(500, {
                    message: 'Internal Server Error',
                })
            }

            const token = c.req.header('Cf-Access-Jwt-Assertion')
            if (!token) {
                throw new HTTPException(401, { message: 'Unauthorized' })
            }

            let email: string
            try {
                const { payload } = await jwtVerify(token, keys(teamDomain), {
                    issuer: `https://${teamDomain}`,
                    audience,
                    algorithms: ['RS256'],
                })
                if (typeof payload.email !== 'string' || payload.email === '') {
                    throw new Error('Token has no email claim')
                }
                email = payload.email
            } catch (error) {
                // Log why, never the token itself.
                const reason =
                    error instanceof Error
                        ? ((error as Error & { code?: string }).code ??
                          error.message)
                        : 'unknown'
                console.warn(`Rejected Access token: ${reason}`)
                throw new HTTPException(401, { message: 'Unauthorized' })
            }

            c.set('identity', { email })
            await next()
        },
    )
}
