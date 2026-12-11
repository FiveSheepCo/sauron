import { graphql } from '../cloudflare.ts'
import { type CheckOptions, defineCheck } from '../definitions.ts'
import { type Duration, durationMs } from '../duration.ts'
import { lastWindow, plural } from './cloudflare.ts'
import type { CheckComponent, CheckKind } from './types.ts'

export type CronRunsParams = {
    /** Worker script name, such as `my-api`. */
    script: string
    /** Only runs of this schedule, as written in the Worker's config, such as `0 3 * * *`. */
    cron?: string
    /** Window the runs are counted over, ending five minutes before the run. */
    within: Duration
}

/** Analytics arrive with a few minutes' delay. */
const ANALYTICS_DELAY_MS = 5 * 60_000

/** More rows than a once-a-minute schedule has in a week. */
const MAX_RUNS = 10_000

/**
 * A Worker's Cron Trigger runs from GraphQL's `workersInvocationsScheduled` (one row per run,
 * with its status). The check fails only when the runs can't be read; rules on its metrics
 * raise the alerts:
 * - `runs`: runs in the window (0 means the schedule stopped firing or the Worker is gone)
 * - `failed`: runs whose status isn't `success` (an exception, or a CPU or memory limit)
 * - `sinceLastRunMs`: time from the newest run to the end of the window (the window's length
 *   when there was none)
 */
export const cronRunsKind: CheckKind<CronRunsParams> = {
    integrations: ['cloudflareApi'],
    async run(params, { env, signal, now }) {
        const to = now - ANALYTICS_DELAY_MS
        const windowMs = durationMs(params.within)
        const from = to - windowMs
        const account = await graphql<{
            workersInvocationsScheduled: {
                cron: string
                status: string
                datetime: string
            }[]
        }>(
            env,
            `query ($account: String!, $filter: AccountWorkersInvocationsScheduledFilter_InputObject!) {
                viewer { accounts(filter: { accountTag: $account }) {
                    workersInvocationsScheduled(limit: ${MAX_RUNS}, filter: $filter, orderBy: [datetime_DESC]) {
                        cron status datetime
                    }
                } }
            }`,
            {
                filter: {
                    scriptName: params.script,
                    ...(params.cron ? { cron: params.cron } : {}),
                    datetime_geq: new Date(from).toISOString(),
                    datetime_lt: new Date(to).toISOString(),
                },
            },
            signal,
        )

        const runs = account.workersInvocationsScheduled
        const failures = new Map<string, number>()
        for (const run of runs)
            if (run.status !== 'success')
                failures.set(run.status, (failures.get(run.status) ?? 0) + 1)
        const failed = [...failures.values()].reduce((sum, n) => sum + n, 0)
        const newest = runs[0] ? Date.parse(runs[0].datetime) : undefined
        const sinceLastRunMs =
            newest === undefined ? windowMs : Math.max(0, to - newest)

        const components: CheckComponent[] = [...failures]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([status, count]) => ({
                name: `${status} ×${count}`,
                status: 'fail',
            }))
        const over = lastWindow(params.within)
        const message =
            runs.length === 0
                ? `No runs over ${over}`
                : failed === 0
                  ? `${plural(runs.length, 'run')} over ${over}, all succeeded`
                  : `${failed} of ${plural(runs.length, 'run')} failed over ${over}`
        return {
            status: 'pass',
            message,
            metrics: { runs: runs.length, failed, sinceLastRunMs },
            ...(components.length > 0 && { components }),
        }
    },
}

export function cronRuns(
    id: string,
    options: Pick<CronRunsParams, 'script'> &
        Partial<CronRunsParams> &
        CheckOptions,
) {
    const { script, cron, within = '1d', ...check } = options
    return defineCheck(
        id,
        'cronRuns',
        { script, within, ...(cron ? { cron } : {}) },
        check,
    )
}
