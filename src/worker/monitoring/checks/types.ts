import type { Integration } from '../../integrations.ts'
import type { Monitoring } from '../config.ts'

export type CheckStatus = 'pass' | 'fail'

/** What a single run of a check found. */
export type CheckOutcome = {
    status: CheckStatus
    /**
     * Short, human-readable summary, shown on the dashboard and in alerts. Keep failure
     * messages stable between runs (no timings), and never include secrets or user data.
     */
    message: string
    latencyMs?: number
    /** Numeric measurements that conditions can test, such as `latencyMs` or `errorRate`. */
    metrics?: Record<string, number>
    /** The parts the check looked at individually, such as each dependency of a service. */
    components?: CheckComponent[]
}

/** One part of a check's result, shown on its own on the dashboard. */
export type CheckComponent = {
    name: string
    status: CheckStatus
    latencyMs?: number
    /** Why it failed. Same rules as `CheckOutcome.message`. */
    message?: string
    /** What it is or measured, shown while it passes (such as the model behind an alias). */
    detail?: string
}

export type CheckContext = {
    env: Env
    /** Aborted when the check runs out of time. */
    signal: AbortSignal
    now: number
    /** The whole configuration, for checks about what Sauron itself covers. */
    monitoring?: Monitoring
}

/**
 * A kind of check: how something is measured. To add one, implement this interface,
 * export a builder for its definitions, and register it in `checks/index.ts`.
 */
export type CheckKind<Params> = {
    /**
     * Outside services whose secrets its runs use. The instance must enable them in
     * `sauron.cloudflare.ts` (`test/integrations.test.ts` checks the configuration).
     */
    integrations?: readonly Integration[]
    run(params: Params, context: CheckContext): Promise<CheckOutcome>
}
