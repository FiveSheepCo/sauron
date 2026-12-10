import type { NotificationChannel } from '../definitions.ts'
import type { Notifier } from '../engine.ts'
import { allOf, emailNotifier } from './email.ts'

/** Builds the notifier for the configured channels. */
export function createNotifier(
    env: Env,
    channels: NotificationChannel[],
): Notifier {
    return allOf(
        channels.map(channel => {
            switch (channel.type) {
                case 'email':
                    return emailNotifier(env.EMAIL, channel)
                default: {
                    const unknown: never = channel.type
                    throw new Error(`Unknown notification channel "${unknown}"`)
                }
            }
        }),
    )
}
