import { describe, expect, it } from 'vitest'
import { CRON_TRIGGERS } from '../cloudflare.config.ts'
import {
    SCHEDULES,
    scheduleForCron,
} from '../src/worker/monitoring/schedules.ts'

describe('schedules', () => {
    it('every check schedule has a cron trigger in cloudflare.config.ts, and vice versa', () => {
        expect([...CRON_TRIGGERS].sort()).toEqual(
            Object.values(SCHEDULES).sort(),
        )
    })

    it('maps cron triggers back to schedules', () => {
        expect(scheduleForCron('*/5 * * * *')).toBe('5m')
        expect(scheduleForCron('1 2 3 4 5')).toBeUndefined()
    })
})
