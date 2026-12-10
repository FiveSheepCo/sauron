import type { ReactNode } from 'react'

/**
 * Placeholders shaped like the content they stand in for, shown while a page's first data
 * loads, so nothing jumps when it arrives. Screen readers hear "Loading" once per placeholder.
 */
function Loading({
    children,
    className,
}: {
    children: ReactNode
    className?: string
}) {
    return (
        <div className={className} aria-busy="true">
            <span className="visually-hidden">Loading</span>
            <div aria-hidden="true">{children}</div>
        </div>
    )
}

const Line = ({ width, tall }: { width: string; tall?: boolean }) => (
    <span
        className={`skeleton${tall ? ' skeleton-tall' : ''}`}
        style={{ width }}
    />
)

/** The overall status line. */
export function SummarySkeleton() {
    return (
        <Loading className="summary">
            <div className="skeleton-summary">
                <span className="skeleton skeleton-circle" />
                <div className="skeleton-stack">
                    <Line width="220px" tall />
                    <Line width="160px" />
                </div>
            </div>
        </Loading>
    )
}

/** An area page's heading. */
export function AreaHeaderSkeleton() {
    return (
        <Loading className="area-header">
            <div className="skeleton-stack">
                <Line width="140px" tall />
                <Line width="240px" />
            </div>
        </Loading>
    )
}

/** Service cards with a few check rows each. */
export function CardsSkeleton({ count = 3 }: { count?: number }) {
    return (
        <Loading className="services">
            <div className="skeleton-stack skeleton-cards">
                {Array.from({ length: count }, (_, card) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: fixed placeholders
                    <div key={card} className="service skeleton-card">
                        <Line width="30%" tall />
                        {[0, 1, 2].map(row => (
                            <div key={row} className="skeleton-row">
                                <Line width="45%" />
                                <span className="skeleton skeleton-bar" />
                            </div>
                        ))}
                    </div>
                ))}
            </div>
        </Loading>
    )
}

/** The status page's areas panel: one row per area. */
export function AreasSkeleton() {
    return (
        <Loading className="panel">
            <div className="skeleton-stack">
                {[0, 1, 2, 3].map(row => (
                    <div key={row} className="skeleton-area">
                        <Line width="90px" tall />
                        <Line width="180px" />
                    </div>
                ))}
            </div>
        </Loading>
    )
}

/** A panel with a heading and a few rows, such as a list of incidents. */
export function PanelSkeleton({ rows = 3 }: { rows?: number }) {
    return (
        <Loading className="panel">
            <div className="skeleton-stack">
                <Line width="180px" tall />
                {Array.from({ length: rows }, (_, row) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: fixed placeholders
                    <div key={row} className="skeleton-stack skeleton-row">
                        <Line width="55%" />
                        <Line width="35%" />
                    </div>
                ))}
            </div>
        </Loading>
    )
}

/** Where an uptime bar goes while the history loads. */
export function UptimeSkeleton() {
    return (
        <div className="uptime" aria-hidden="true">
            <span className="skeleton skeleton-bar" />
            <span className="uptime-value" />
        </div>
    )
}
