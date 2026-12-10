import { Link } from '@tanstack/react-router'
import { useId, useState } from 'react'
import type { Area } from '../../shared/areas.ts'
import {
    type AreaInfo,
    areaServices,
    checkHealth,
    checkKey,
    type History,
    type Overview,
    useHistory,
    useOverview,
} from '../overview.ts'
import { useNow } from '../time.ts'
import { OpenIncidents } from './AreaPage.tsx'
import { RecentIncidents } from './Incidents.tsx'
import { Summary, summarize } from './Services.tsx'
import { AreasSkeleton } from './Skeleton.tsx'
import {
    type HealthStatus,
    STATUS_LABELS,
    StatusIcon,
    StatusLabel,
    statusOf,
} from './StatusIcon.tsx'

/** At a glance: overall status, what's open, and one tile per area. */
export function StatusPage() {
    const overview = useOverview()
    const now = useNow(15_000)
    // The tiles show the last day; it's the same query the uptime bars use for "24 hours".
    const history = useHistory('24h')

    return (
        <>
            <Summary />
            {overview.isPending && <AreasSkeleton />}
            {overview.data && (
                <OpenIncidents services={overview.data.services} now={now} />
            )}
            {overview.data && (
                <section className="panel areas" aria-label="Areas">
                    {overview.data.areas.map(area => (
                        <AreaRow
                            key={area.id}
                            area={area}
                            overview={overview.data}
                            history={history.data}
                        />
                    ))}
                </section>
            )}
            <RecentIncidents />
        </>
    )
}

type Item = {
    key: string
    name: string
    status: HealthStatus
    /** What's wrong, or a short note when nothing is. */
    detail: string
    /** History keys of the checks behind it. */
    checkKeys: string[]
    /** Titles of its open notices, which don't affect its status. */
    notices: string[]
}

/** Services, or single checks for areas like websites where each check is a thing of its own. */
function itemsOf(overview: Overview, area: AreaInfo): Item[] {
    const services = areaServices(overview, area.id)
    if (area.counts === 'checks') {
        return services.flatMap(service =>
            service.checks.map(check => ({
                key: checkKey(service, check),
                name: check.name,
                status: checkHealth(check),
                detail: summarize(check),
                checkKeys: [checkKey(service, check)],
                notices: check.notices.map(notice => notice.title),
            })),
        )
    }
    return services.map(service => {
        const failing = service.checks.filter(c => c.status === 'down')
        const incident = service.incidents[0]
        const notices = service.checks.flatMap(c => c.notices)
        const notice = notices[0]
        const detail = incident
            ? (incident.ruleTitle ?? `${incident.checkName} failed`)
            : failing.length > 0
              ? `${failing.map(c => c.name).join(', ')} failed, not confirmed yet`
              : notice
                ? `Notice: ${notice.title}`
                : service.checks.every(c => c.status === 'unknown')
                  ? 'Not run yet'
                  : `${service.checks.length} ${service.checks.length === 1 ? 'check' : 'checks'} passing`
        return {
            key: service.id,
            name: service.name,
            status: service.status,
            detail,
            checkKeys: service.checks.map(check => checkKey(service, check)),
            notices: notices.map(n => n.title),
        }
    })
}

/** Key numbers some checks report, shown on their area's tile. */
function highlights(overview: Overview, area: Area) {
    return areaServices(overview, area).flatMap(service =>
        service.checks.flatMap(check => {
            if (check.kind === 'aiSpend' && 'spendToProceeds' in check.metrics)
                return [
                    {
                        key: checkKey(service, check),
                        label: service.name,
                        value: `${Math.round((check.metrics.spendToProceeds ?? 0) * 100)}% of proceeds`,
                    },
                ]
            if (check.kind === 'openRouterCredits' && check.metrics.runwayDays)
                return [
                    {
                        key: checkKey(service, check),
                        label: `${service.name} credit`,
                        value:
                            check.metrics.runwayDays >= 9999
                                ? 'No recent spend'
                                : `About ${check.metrics.runwayDays} days left`,
                    },
                ]
            return []
        }),
    )
}

function uptime(history: History | undefined, keys: string[]) {
    if (!history) return null
    let runs = 0
    let failures = 0
    for (const key of keys)
        for (const bucket of history.checks[key] ?? []) {
            runs += bucket.runs
            failures += bucket.failures
        }
    if (runs === 0) return null
    if (failures === 0) return '100%'
    return `${Math.floor(((runs - failures) / runs) * 1000) / 10}%`
}

/**
 * One area as a row of the areas panel: name, status, and what's wrong on one line, with
 * problems, notices, and key numbers below. The rows share their columns, so they line up.
 */
function AreaRow({
    area,
    overview,
    history,
}: {
    area: AreaInfo
    overview: Overview
    history: History | undefined
}) {
    const [expanded, setExpanded] = useState(false)
    const detailsId = useId()
    const status = area.status
    const items = itemsOf(overview, area)
    const healthy = items.filter(item => item.status === 'up').length
    const waiting = items.filter(item => item.status === 'unknown').length
    const problems = items.filter(
        item => item.status !== 'up' && item.status !== 'unknown',
    )
    // Lasting conditions on healthy items, listed after the problems in ink, not status colors.
    const notices = items.flatMap(item =>
        item.status === 'up'
            ? item.notices.map(title => ({
                  key: `${item.key}/${title}`,
                  name: item.name,
                  title,
              }))
            : [],
    )
    const open = areaServices(overview, area.id).reduce(
        (sum, service) => sum + service.incidents.length,
        0,
    )
    const numbers = highlights(overview, area.id)

    return (
        <article className="area-row">
            <h3 className="area-row-name">
                <Link to="/$area" params={{ area: area.id }}>
                    {area.name}
                </Link>
            </h3>
            <p className="area-row-status">
                <StatusLabel health={status} />
                <span className="area-row-count">
                    {healthy === items.length
                        ? `All ${items.length} healthy`
                        : `${healthy} of ${items.length} healthy`}
                    {waiting > 0 && ` · ${waiting} not checked yet`}
                    {open > 0 &&
                        ` · ${open} open ${open === 1 ? 'incident' : 'incidents'}`}
                </span>
            </p>
            <button
                type="button"
                className="tile-toggle area-row-toggle"
                aria-expanded={expanded}
                aria-controls={detailsId}
                aria-label={`${expanded ? 'Hide' : 'Show'} ${area.name} details`}
                onClick={() => setExpanded(!expanded)}
            >
                {expanded ? 'Hide details' : 'Details'}
            </button>

            {problems.length + notices.length > 0 && (
                <ul className="tile-problems area-row-extra">
                    {problems.map(item => (
                        <li key={item.key}>
                            <StatusIcon
                                status={statusOf(item.status)}
                                size={12}
                            />
                            <span>
                                <strong>{item.name}</strong>: {item.detail}
                            </span>
                        </li>
                    ))}
                    {notices.map(notice => (
                        <li key={notice.key} className="tile-notice">
                            <StatusIcon
                                status="notice"
                                size={12}
                                label="Notice"
                            />
                            <span>
                                <strong>{notice.name}</strong>: {notice.title}
                            </span>
                        </li>
                    ))}
                </ul>
            )}

            {numbers.length > 0 && (
                <dl className="tile-stats area-row-extra">
                    {numbers.map(number => (
                        <div key={number.key}>
                            <dt>{number.label}</dt>
                            <dd>{number.value}</dd>
                        </div>
                    ))}
                </dl>
            )}

            {expanded && (
                <ul className="tile-items area-row-extra" id={detailsId}>
                    {items.map(item => {
                        const share = uptime(history, item.checkKeys)
                        return (
                            <li key={item.key} className="tile-item">
                                <StatusIcon
                                    status={statusOf(item.status)}
                                    size={14}
                                    label={STATUS_LABELS[item.status]}
                                />
                                <span className="tile-item-name">
                                    {item.name}
                                </span>
                                <span className="tile-item-detail">
                                    {item.detail}
                                </span>
                                <span
                                    className="tile-item-uptime"
                                    title="Share of passing runs in the last 24 hours"
                                >
                                    {share ?? '—'}
                                </span>
                            </li>
                        )
                    })}
                </ul>
            )}
        </article>
    )
}
