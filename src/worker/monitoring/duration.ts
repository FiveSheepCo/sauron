/** A duration such as `"30s"`, `"15m"`, `"24h"` or `"14d"`. */
export type Duration = `${number}${'s' | 'm' | 'h' | 'd'}`

const UNIT_MS = {
    s: 1_000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
} as const

export function isDuration(value: string): value is Duration {
    return /^\d+(\.\d+)?[smhd]$/.test(value)
}

/** Converts a duration to milliseconds. */
export function durationMs(duration: Duration): number {
    const match = /^(\d+(?:\.\d+)?)([smhd])$/.exec(duration)
    if (!match) {
        throw new Error(`Invalid duration: ${duration}`)
    }
    return Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS]
}
