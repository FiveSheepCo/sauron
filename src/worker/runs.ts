import { monitoring as defaultMonitoring } from '../../sauron.config.ts'
import type { Monitoring } from './monitoring/config.ts'
import { type RunSummary, runChecks } from './monitoring/engine.ts'
import { createNotifier } from './monitoring/notify/index.ts'
import { SCHEDULE_NAMES, type Schedule } from './monitoring/schedules.ts'
import { D1Store } from './monitoring/store.ts'

/** A manual run requested from the dashboard, delivered through the `sauron-runs` queue. */
export type RunRequest = {
    schedule: Schedule
    requestedBy: string
    requestedAt: number
}

export function isSchedule(value: unknown): value is Schedule {
    return (
        typeof value === 'string' &&
        (SCHEDULE_NAMES as string[]).includes(value)
    )
}

/** Runs every check on a schedule. Used by the cron triggers and by manual runs alike. */
export function runSchedule(
    env: Env,
    schedule: Schedule,
    monitoring: Monitoring = defaultMonitoring,
): Promise<RunSummary> {
    return runChecks(monitoring, schedule, {
        store: new D1Store(env.DB),
        notifier: createNotifier(env, monitoring.config.notify),
        env,
    })
}

/** Handles a batch from the `sauron-runs` queue. Never retries: a failed run stays failed. */
export async function handleRunRequests(
    batch: MessageBatch<unknown>,
    env: Env,
) {
    for (const message of batch.messages) {
        const request = message.body as Partial<RunRequest> | null
        if (!request || !isSchedule(request.schedule)) {
            console.error('Ignoring an invalid run request')
            message.ack()
            continue
        }
        try {
            const summary = await runSchedule(env, request.schedule)
            console.log('Manual run finished', {
                requestedBy: request.requestedBy,
                ...summary,
            })
        } catch (error) {
            console.error(
                `Manual run of the ${request.schedule} schedule failed`,
                error,
            )
        }
        message.ack()
    }
}
