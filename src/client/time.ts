import { useEffect, useState } from 'react'

/** Re-renders periodically so relative times ("2 min ago") stay current. */
export function useNow(intervalMs: number) {
    const [now, setNow] = useState(() => Date.now())
    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), intervalMs)
        return () => clearInterval(timer)
    }, [intervalMs])
    return now
}

export function ago(then: number, now: number) {
    const seconds = Math.max(0, Math.round((now - then) / 1000))
    if (seconds < 60) return `${seconds} s ago`
    const minutes = Math.round(seconds / 60)
    if (minutes < 60) return `${minutes} min ago`
    const hours = Math.round(minutes / 60)
    if (hours < 48) return `${hours} h ago`
    return `${Math.round(hours / 24)} days ago`
}

/** "1 h 30 min", "3 days 2 h", "less than a minute". */
export function duration(ms: number) {
    const minutes = Math.floor(ms / 60_000)
    if (minutes < 1) return 'less than a minute'
    if (minutes < 60) return `${minutes} min`
    const hours = Math.floor(minutes / 60)
    if (hours < 48) {
        const rest = minutes % 60
        return rest > 0 ? `${hours} h ${rest} min` : `${hours} h`
    }
    const days = Math.floor(hours / 24)
    const rest = hours % 24
    return rest > 0 ? `${days} days ${rest} h` : `${days} days`
}

/** Date and time in the viewer's locale and time zone. */
export function dateTime(ms: number) {
    return new Date(ms).toLocaleString(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
    })
}

export function time(ms: number) {
    return new Date(ms).toLocaleTimeString(undefined, { timeStyle: 'short' })
}
