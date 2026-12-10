import { createApp } from './app.ts'
import { scheduleForCron } from './monitoring/schedules.ts'
import { handleRunRequests, runSchedule } from './runs.ts'

const app = createApp({
    // During `cf dev` there is no Access in front of the Worker, so requests to localhost
    // get a fixed identity. Production builds compile this to `undefined`.
    devIdentity: import.meta.env.DEV ? { email: 'dev@localhost' } : undefined,
})

export default {
    fetch: app.fetch,

    async scheduled(controller, env) {
        const schedule = scheduleForCron(controller.cron)
        if (!schedule) {
            console.error(`No schedule for cron trigger "${controller.cron}"`)
            return
        }
        console.log('Checks finished', await runSchedule(env, schedule))
    },

    // Manual runs requested with the dashboard's "Run now" button.
    queue: (batch, env) => handleRunRequests(batch, env),
} satisfies ExportedHandler<Env>
