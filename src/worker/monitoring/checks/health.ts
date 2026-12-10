import { type CheckOptions, defineCheck } from '../definitions.ts'
import type { CheckComponent, CheckKind } from './types.ts'

/**
 * What a service's `Health` entrypoint returns. Each monitored service defines the same shape
 * in its own `src/helpers/health.ts` (or `src/health.ts`).
 */
export type HealthReport = {
    ok: boolean
    checks: { name: string; ok: boolean; latencyMs: number; error?: string }[]
}

type HealthEntrypoint = { check(): Promise<HealthReport> }

/** Names of the service bindings in `Env`, as declared in cloudflare.config.ts. */
export type ServiceBindingName = {
    [K in keyof Env]: Env[K] extends Fetcher ? K : never
}[keyof Env]

export type HealthCheckParams = {
    /** The service binding to the service's `Health` entrypoint. */
    binding: ServiceBindingName
}

/**
 * Calls a service's `Health` entrypoint over a service binding. The service checks its own
 * dependencies (databases, KV) and reports each one. It never goes over the internet, so it
 * complements the reachability check, which covers the public path.
 */
export const healthCheckKind: CheckKind<HealthCheckParams> = {
    async run({ binding }, { env }) {
        const target = env[binding] as unknown as HealthEntrypoint | undefined
        if (!target) {
            return {
                status: 'fail',
                message: `Service binding ${binding} is missing`,
            }
        }

        const started = Date.now()
        let report: HealthReport
        try {
            report = await target.check()
        } catch (error) {
            return {
                status: 'fail',
                message: `Health check call failed: ${error instanceof Error ? error.message : String(error)}`,
            }
        }
        const latencyMs = Date.now() - started

        const metrics: Record<string, number> = { latencyMs }
        for (const dependency of report.checks) {
            metrics[`${dependency.name}.latencyMs`] = dependency.latencyMs
        }
        const components: CheckComponent[] = report.checks.map(dependency => ({
            name: dependency.name,
            status: dependency.ok ? 'pass' : 'fail',
            latencyMs: dependency.latencyMs,
            ...(dependency.error ? { message: dependency.error } : {}),
        }))
        const total = report.checks.length

        if (report.ok) {
            return {
                status: 'pass',
                message:
                    total === 1
                        ? 'Dependency healthy'
                        : `All ${total} dependencies healthy`,
                latencyMs,
                metrics,
                components,
            }
        }
        const failing = report.checks
            .filter(dependency => !dependency.ok)
            .map(
                dependency =>
                    `${dependency.name}: ${dependency.error ?? 'failed'}`,
            )
        return {
            status: 'fail',
            message:
                failing.length > 0 ? failing.join('; ') : 'Reported unhealthy',
            latencyMs,
            metrics,
            components,
        }
    },
}

/** Defines a health check against a service's `Health` entrypoint. */
export function healthCheck(
    id: string,
    options: HealthCheckParams & CheckOptions,
) {
    const { binding, ...check } = options
    return defineCheck(id, 'health', { binding }, check)
}
