import type { ReactNode } from 'react'

/**
 * `caution`: something failed, but it isn't confirmed yet; less urgent than `warning`.
 * `notice`: a lasting condition worth knowing about that isn't a malfunction; not a status
 * color, since it never changes a status.
 */
export type Status =
    | 'good'
    | 'caution'
    | 'warning'
    | 'critical'
    | 'notice'
    | 'unknown'

/** Health of a service or check, as reported by the API (see `overview.ts`). */
export type HealthStatus =
    | 'up'
    | 'unconfirmed'
    | 'degraded'
    | 'down'
    | 'unknown'

export function statusOf(health: HealthStatus | 'pass' | 'fail'): Status {
    switch (health) {
        case 'up':
        case 'pass':
            return 'good'
        case 'unconfirmed':
            return 'caution'
        case 'degraded':
            return 'warning'
        case 'down':
        case 'fail':
            return 'critical'
        default:
            return 'unknown'
    }
}

export const STATUS_LABELS: Record<HealthStatus, string> = {
    up: 'Operational',
    unconfirmed: 'Possible issue',
    degraded: 'Degraded',
    down: 'Outage',
    unknown: 'No data yet',
}

/**
 * A status shape: a check in a circle, an exclamation in an outlined triangle (caution) or a
 * filled one (warning), a cross in a circle, an "i" in a ring (notice), or a dashed ring. The
 * shape differs per status, so it never relies on color alone; pair it with a text label
 * wherever there's room.
 */
export function StatusIcon({
    status,
    size = 16,
    label,
}: {
    status: Status
    size?: number
    label?: string
}) {
    const props = {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        className: `status-icon status-icon-${status}`,
    }
    const shape = SHAPES[status]
    // With a label it's announced as an image; without one it's decorative.
    return label ? (
        <svg {...props} role="img" aria-label={label}>
            <title>{label}</title>
            {shape}
        </svg>
    ) : (
        <svg {...props} aria-hidden="true">
            {shape}
        </svg>
    )
}

const SHAPES: Record<Status, ReactNode> = {
    good: (
        <>
            <circle cx="8" cy="8" r="8" className="status-icon-fill" />
            <path d="M4.6 8.3 7 10.6l4.4-4.9" className="status-icon-mark" />
        </>
    ),
    caution: (
        <>
            <path
                d="M8 2.2 14.6 13.6H1.4L8 2.2Z"
                className="status-icon-outline"
            />
            <path d="M8 6.4v3M8 11.3v.1" className="status-icon-mark" />
        </>
    ),
    warning: (
        <>
            <path d="M8 1.2 15.2 14H.8L8 1.2Z" className="status-icon-fill" />
            <path d="M8 5.8v3.6M8 11.6v.1" className="status-icon-mark" />
        </>
    ),
    critical: (
        <>
            <circle cx="8" cy="8" r="8" className="status-icon-fill" />
            <path
                d="m5.4 5.4 5.2 5.2m0-5.2-5.2 5.2"
                className="status-icon-mark"
            />
        </>
    ),
    notice: (
        <>
            <circle cx="8" cy="8" r="6.7" className="status-icon-outline" />
            <path d="M8 7.3v3.9M8 4.8v.1" className="status-icon-mark" />
        </>
    ),
    unknown: <circle cx="8" cy="8" r="6.5" className="status-icon-ring" />,
}

/** Icon plus text label. */
export function StatusLabel({ health }: { health: HealthStatus }) {
    return (
        <span className={`status-label status-label-${statusOf(health)}`}>
            <StatusIcon status={statusOf(health)} />
            {STATUS_LABELS[health]}
        </span>
    )
}
