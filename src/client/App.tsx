import { useQuery } from '@tanstack/react-query'
import { Link, Outlet, useLocation } from '@tanstack/react-router'
import { useEffect, useRef } from 'react'
import { api, unwrap } from './api.ts'
import { FlamingEye } from './components/FlamingEye.tsx'
import {
    STATUS_LABELS,
    StatusIcon,
    statusOf,
} from './components/StatusIcon.tsx'
import { useOverview } from './overview.ts'

/** The frame around every page: the eye, the navigation, and Sauron's own status. */
export function Layout() {
    const me = useQuery({
        queryKey: ['me'],
        queryFn: () => unwrap(api.me.$get()),
        refetchInterval: false,
    })
    // Shared with the pages, so the navigation adds no requests where they load it anyway.
    const overview = useOverview()
    const openIncidents =
        overview.data?.services.reduce(
            (sum, service) => sum + service.incidents.length,
            0,
        ) ?? 0
    // On narrow screens the navigation scrolls sideways; keep the current page's item visible.
    const nav = useRef<HTMLElement>(null)
    const pathname = useLocation({ select: location => location.pathname })
    useEffect(() => {
        // Runs again on every page change.
        void pathname
        nav.current
            ?.querySelector('[data-status="active"]')
            ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }, [pathname])
    const status = useQuery({
        queryKey: ['status'],
        queryFn: () => unwrap(api.status.$get()),
    })

    const api_ = status.isPending
        ? 'unknown'
        : status.isError
          ? 'critical'
          : 'good'
    const database = status.isPending
        ? 'unknown'
        : status.data?.database === 'ok'
          ? 'good'
          : 'critical'

    return (
        <div className="page">
            <header className="masthead">
                <FlamingEye
                    className="masthead-eye"
                    status={overview.data?.status ?? 'unknown'}
                />
                {/* The page's heading, for screen readers; the eye is the visible title. */}
                <h1 className="visually-hidden">Sauron</h1>
                {me.data && <span className="whoami">{me.data.email}</span>}
                <nav className="nav" aria-label="Pages" ref={nav}>
                    <Link
                        to="/"
                        className="nav-link"
                        activeOptions={{ exact: true }}
                    >
                        Status
                    </Link>
                    <Link to="/all" className="nav-link">
                        All checks
                    </Link>
                    {/* The areas come from the configuration, through the overview. */}
                    {overview.data?.areas.map(area => {
                        const health = area.status
                        // Marked only when something is wrong, so a problem stands out from any page.
                        const marked =
                            health !== undefined &&
                            health !== 'up' &&
                            health !== 'unknown'
                        return (
                            <Link
                                key={area.id}
                                to="/$area"
                                params={{ area: area.id }}
                                className="nav-link"
                            >
                                {area.name}
                                {marked && (
                                    <StatusIcon
                                        status={statusOf(health)}
                                        size={12}
                                        label={STATUS_LABELS[health]}
                                    />
                                )}
                            </Link>
                        )
                    })}
                    <Link to="/incidents" className="nav-link">
                        Incidents
                        {openIncidents > 0 && (
                            <span className="nav-count">
                                {openIncidents}
                                <span className="visually-hidden"> open</span>
                            </span>
                        )}
                    </Link>
                </nav>
            </header>

            <main className="content">
                <Outlet />
            </main>

            <footer className="footer">
                <span>Sauron</span>
                <span className="footer-item">
                    <StatusIcon status={api_} size={12} /> API
                </span>
                <span className="footer-item">
                    <StatusIcon status={database} size={12} /> Database
                </span>
                {status.data && (
                    <span>
                        Checked{' '}
                        {new Date(status.data.checkedAt).toLocaleTimeString()}
                    </span>
                )}
            </footer>
        </div>
    )
}
