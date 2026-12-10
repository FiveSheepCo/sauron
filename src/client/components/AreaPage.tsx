import { Link } from '@tanstack/react-router'
import type { Area } from '../../shared/areas.ts'
import {
    type AreaInfo,
    areaInfo,
    areaServices,
    checkHealth,
    checkKey,
    type History,
    hasCosts,
    type Service,
    type ServiceIncident,
    useHistory,
    useOverview,
} from '../overview.ts'
import { ago, duration, useNow } from '../time.ts'
import { Costs } from './Costs.tsx'
import { RangeSwitch, useRange } from './RangeSwitch.tsx'
import { ServiceCard } from './Services.tsx'
import {
    AreaHeaderSkeleton,
    CardsSkeleton,
    UptimeSkeleton,
} from './Skeleton.tsx'
import {
    type HealthStatus,
    StatusIcon,
    StatusLabel,
    statusOf,
} from './StatusIcon.tsx'
import { UptimeBar } from './UptimeBar.tsx'

/** One area of the dashboard: its open incidents, then its services' checks. */
export function AreaPage({ area }: { area: Area }) {
    const overview = useOverview()
    const now = useNow(15_000)
    const [range, setRange] = useRange()
    const history = useHistory(range)

    if (overview.isPending)
        return (
            <>
                <AreaHeaderSkeleton />
                <CardsSkeleton />
            </>
        )
    if (overview.isError) {
        return (
            <p className="notice">
                Couldn't load the status: {overview.error.message}
            </p>
        )
    }
    const meta = areaInfo(overview.data, area)
    if (!meta) return <p className="notice">There's no such page.</p>
    const services = areaServices(overview.data, area)
    const status = meta.status

    return (
        <>
            <header className="area-header">
                <div className="area-title">
                    <div className="area-title-line">
                        <h2>{meta.name}</h2>
                        <StatusLabel health={status} />
                    </div>
                    <p className="area-description">
                        {meta.description && <>{meta.description} · </>}
                        <Link
                            to="/incidents"
                            search={{ area }}
                            className="area-link"
                        >
                            Incident history
                        </Link>
                    </p>
                </div>
                <RangeSwitch range={range} onChange={setRange} />
            </header>

            <OpenIncidents services={services} area={meta} now={now} />

            <section
                className={`services${history.isPlaceholderData ? ' stale' : ''}`}
                aria-label={meta.name}
                aria-busy={history.isPlaceholderData}
            >
                {services.map(service =>
                    meta.counts === 'checks' ? (
                        <SiteTable
                            key={service.id}
                            service={service}
                            history={history.data}
                            now={now}
                        />
                    ) : (
                        <ServiceCard
                            key={service.id}
                            service={service}
                            history={history.data}
                            now={now}
                            showIncidents={false}
                        />
                    ),
                )}
            </section>

            {hasCosts(overview.data, area) && <Costs />}
        </>
    )
}

type OpenIncident = ServiceIncident & { serviceName: string }

/**
 * The open incidents of the given services, newest first, with a link to the history; nothing
 * while none are open.
 */
export function OpenIncidents({
    services,
    area,
    now,
}: {
    services: Service[]
    /** The area the services are from, if any: links to its incident history. */
    area?: AreaInfo
    now: number
}) {
    const open: OpenIncident[] = services
        .flatMap(service =>
            service.incidents.map(incident => ({
                ...incident,
                serviceName: service.name,
            })),
        )
        .sort((a, b) => b.openedAt - a.openedAt)
    // Nothing to say while nothing is open; the history is linked from the page's heading.
    if (open.length === 0) return null

    return (
        <section className="panel" aria-labelledby="open-incidents">
            <header className="panel-header">
                <h2 id="open-incidents">Open incidents</h2>
                <Link
                    to="/incidents"
                    search={area ? { area: area.id } : {}}
                    className="panel-link"
                >
                    {area ? `${area.name} incident history` : 'History'}
                </Link>
            </header>
            <ul className="incident-list">
                {open.map(incident => (
                    <li
                        key={incident.id}
                        className="incident-row incident-row-open"
                    >
                        <StatusIcon
                            status={
                                incident.severity === 'critical'
                                    ? 'critical'
                                    : 'warning'
                            }
                            label={
                                incident.severity === 'critical'
                                    ? 'Critical'
                                    : 'Warning'
                            }
                        />
                        <div className="incident-row-body">
                            <Link
                                to="/incidents/$incidentId"
                                params={{
                                    incidentId: String(
                                        incident.number ?? incident.id,
                                    ),
                                }}
                                className="incident-row-title"
                            >
                                {incident.number !== null && (
                                    <>
                                        <span className="incident-number">
                                            #{incident.number}
                                        </span>{' '}
                                    </>
                                )}
                                {incident.serviceName}:{' '}
                                {incident.ruleTitle ??
                                    `${incident.checkName} failed`}
                            </Link>
                            <p className="incident-row-message">
                                {incident.lastMessage}
                            </p>
                            <p className="incident-row-meta">
                                {incident.severity === 'critical'
                                    ? 'Critical'
                                    : 'Warning'}{' '}
                                · open for {duration(now - incident.openedAt)}
                            </p>
                        </div>
                    </li>
                ))}
            </ul>
        </section>
    )
}

const SITE_LABELS: Record<HealthStatus, string> = {
    up: 'Up',
    unconfirmed: 'Possible issue',
    degraded: 'Degraded',
    down: 'Down',
    unknown: 'Not run yet',
}

/** Sites have one check each, so they read best as a table: one row per site. */
function SiteTable({
    service,
    history,
    now,
}: {
    service: Service
    history: History | undefined
    now: number
}) {
    return (
        <article className="service">
            <header className="service-header">
                <div className="service-title">
                    <h3>{service.name}</h3>
                    {service.description && (
                        <p className="service-description">
                            {service.description}
                        </p>
                    )}
                </div>
                <StatusLabel health={service.status} />
            </header>
            <table className="sites">
                <thead>
                    <tr>
                        <th scope="col">Site</th>
                        <th scope="col">Status</th>
                        <th scope="col" className="sites-optional">
                            Response
                        </th>
                        <th scope="col" className="sites-optional">
                            Checked
                        </th>
                        <th scope="col" className="sites-history">
                            History
                        </th>
                    </tr>
                </thead>
                <tbody>
                    {service.checks.map(check => {
                        const health = checkHealth(check)
                        const state = statusOf(health)
                        return (
                            <tr key={check.id} className={`site-${state}`}>
                                <th scope="row" className="site-name">
                                    {check.name}
                                </th>
                                <td>
                                    <span className="site-status">
                                        <StatusIcon status={state} />
                                        {SITE_LABELS[health]}
                                    </span>
                                    {check.status === 'down' &&
                                        check.message && (
                                            <span className="site-message">
                                                {check.message}
                                            </span>
                                        )}
                                </td>
                                <td className="sites-optional site-number">
                                    {check.latencyMs !== null
                                        ? `${check.latencyMs} ms`
                                        : ''}
                                </td>
                                <td className="sites-optional site-number">
                                    {check.lastRanAt !== null
                                        ? ago(check.lastRanAt, now)
                                        : ''}
                                </td>
                                <td className="sites-history">
                                    {history ? (
                                        <UptimeBar
                                            history={history}
                                            checkKey={checkKey(service, check)}
                                        />
                                    ) : (
                                        <UptimeSkeleton />
                                    )}
                                </td>
                            </tr>
                        )
                    })}
                </tbody>
            </table>
        </article>
    )
}
