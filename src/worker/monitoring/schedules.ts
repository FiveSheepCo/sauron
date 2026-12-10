/**
 * Named check intervals and the cron expression that runs each of them.
 * cloudflare.config.ts registers one cron trigger per entry, so a check can only use an
 * interval that actually has a trigger.
 */
export const SCHEDULES = {
    '1m': '* * * * *',
    '5m': '*/5 * * * *',
    '1h': '0 * * * *',
    '1d': '15 0 * * *',
} as const

export type Schedule = keyof typeof SCHEDULES

export const SCHEDULE_NAMES = Object.keys(SCHEDULES) as Schedule[]

/** Finds the schedule a cron trigger belongs to. */
export function scheduleForCron(cron: string): Schedule | undefined {
    return SCHEDULE_NAMES.find(name => SCHEDULES[name] === cron)
}
