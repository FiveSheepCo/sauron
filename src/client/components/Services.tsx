import { Link } from '@tanstack/react-router'
import { type ReactNode, useEffect, useState } from 'react'
import { api, unwrap } from '../api.ts'
import {
    CHECK_LABELS,
    type Check,
    checkHealth,
    checkKey,
    type History,
    hasCosts,
    type Service,
    useHistory,
    useOverview,
} from '../overview.ts'
import { ago, duration, useNow } from '../time.ts'
import { Costs } from './Costs.tsx'
import { RecentIncidents } from './Incidents.tsx'
import { RangeSwitch, useRange } from './RangeSwitch.tsx'
import { CardsSkeleton, SummarySkeleton, UptimeSkeleton } from './Skeleton.tsx'
import { StatusIcon, StatusLabel, statusOf } from './StatusIcon.tsx'
import { UptimeBar } from './UptimeBar.tsx'

type Component = Check['components'][number]

const KIND_LABELS: Record<string, string> = {
    reachability: 'Reachability',
    health: 'Health check',
    appStoreSalesReports: 'Sales import',
    appStoreNotificationSetup: 'App Store Connect',
    appStoreTestNotifications: 'App Store test',
    appStoreUndeliveredNotifications: 'Notification history',
    openRouterUsage: 'Usage import',
    openRouterCredits: 'Credit balance',
    aiSpend: 'Spend vs proceeds',
    workerErrors: 'Worker metrics',
    aiGatewayErrors: 'AI Gateway',
    cloudflareInventory: 'Cloudflare inventory',
    history: 'Data maintenance',
    modelAliases: 'OpenRouter models',
}

const SCHEDULE_LABELS: Record<string, string> = {
    '1m': 'every minute',
    '5m': 'every 5 minutes',
    '1h': 'hourly',
    '1d': 'daily',
}

const SUMMARY = {
    up: 'All systems operational',
    unconfirmed: 'A check failed, not confirmed yet',
    degraded: 'Some services are degraded',
    down: 'Something is down',
    unknown: 'Waiting for the first checks',
} as const

function plural(count: number, word: string) {
    return `${count} ${word}${count === 1 ? '' : 's'}`
}

/**
 * Overall status, with the button that runs every check now. With `aside` (controls for the
 * page below), it's a page heading: status on the left, the button and `aside` on the right.
 */
export function Summary({ aside }: { aside?: ReactNode } = {}) {
    // Set while a manual run is in progress: when it was requested.
    const [runRequestedAt, setRunRequestedAt] = useState<number | null>(null)
    // Refresh quickly while a manual run is in progress.
    const overview = useOverview(runRequestedAt ? 3_000 : 30_000)
    const now = useNow(runRequestedAt ? 1_000 : 15_000)

    if (overview.isPending) return <SummarySkeleton />
    if (overview.isError) {
        return (
            <p className="notice">
                Couldn't load the status: {overview.error.message}
            </p>
        )
    }

    const { status, services } = overview.data
    const checks = services.flatMap(service => service.checks)
    const lastRun = Math.max(0, ...checks.map(check => check.lastRanAt ?? 0))
    const ranSinceRequest = runRequestedAt
        ? checks.filter(check => (check.lastRanAt ?? 0) >= runRequestedAt)
              .length
        : 0

    return (
        <section
            className={aside ? 'summary summary-heading' : 'summary'}
            aria-live="polite"
        >
            <StatusIcon status={statusOf(status)} size={28} />
            <div className="summary-text">
                <h2 className="summary-title">{SUMMARY[status]}</h2>
                <p className="summary-meta">
                    {plural(services.length, 'service')} ·{' '}
                    {plural(checks.length, 'check')}
                    {lastRun > 0 && <> · last run {ago(lastRun, now)}</>}
                </p>
            </div>
            <RunNowButton
                requestedAt={runRequestedAt}
                done={ranSinceRequest}
                total={checks.length}
                now={now}
                onRequested={setRunRequestedAt}
                onFinished={() => setRunRequestedAt(null)}
            />
            {aside}
        </section>
    )
}

/** Every service and check, with incidents and costs: everything on one page. */
export function AllChecks() {
    const overview = useOverview()
    const now = useNow(15_000)
    const [range, setRange] = useRange()
    const history = useHistory(range)

    return (
        <>
            <Summary
                aside={<RangeSwitch range={range} onChange={setRange} />}
            />
            {overview.isPending && <CardsSkeleton count={4} />}
            {overview.data && (
                <section
                    className={`services${history.isPlaceholderData ? ' stale' : ''}`}
                    aria-label="Services"
                    aria-busy={history.isPlaceholderData}
                >
                    {overview.data.services.map(service => (
                        <ServiceCard
                            key={service.id}
                            service={service}
                            history={history.data}
                            now={now}
                        />
                    ))}
                </section>
            )}
            <RecentIncidents />
            {overview.data && hasCosts(overview.data) && <Costs />}
        </>
    )
}

/** A manual run gives up waiting for results after this long (the queue may still finish it). */
const RUN_WAIT_MS = 4 * 60_000

/**
 * Queues a run of every schedule (POST /api/run). The checks run in the background, and the
 * overview shows their results as they come in.
 */
function RunNowButton({
    requestedAt,
    done,
    total,
    now,
    onRequested,
    onFinished,
}: {
    requestedAt: number | null
    done: number
    total: number
    now: number
    onRequested: (at: number) => void
    onFinished: () => void
}) {
    const [error, setError] = useState<string | null>(null)
    const [queuing, setQueuing] = useState(false)
    const finished =
        requestedAt !== null &&
        (done >= total || now - requestedAt > RUN_WAIT_MS)

    useEffect(() => {
        if (finished) onFinished()
    }, [finished, onFinished])

    async function run() {
        setError(null)
        setQueuing(true)
        try {
            const result = await unwrap(api.run.$post())
            onRequested(result.requestedAt)
        } catch (failure) {
            setError(
                failure instanceof Error
                    ? failure.message
                    : 'Could not start the run',
            )
        } finally {
            setQueuing(false)
        }
    }

    const running = requestedAt !== null
    return (
        <div className="run-now">
            <button
                type="button"
                className="button"
                onClick={run}
                disabled={running || queuing}
            >
                {queuing
                    ? 'Starting…'
                    : running
                      ? `Running… ${done} of ${total}`
                      : 'Run all checks now'}
            </button>
            {error && <span className="run-now-error">{error}</span>}
        </div>
    )
}

export function ServiceCard({
    service,
    history,
    now,
    showIncidents = true,
}: {
    service: Service
    history: History | undefined
    now: number
    /** Off where the page lists the open incidents above the cards already. */
    showIncidents?: boolean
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

            {showIncidents && service.incidents.length > 0 && (
                <ul className="incidents">
                    {service.incidents.map(incident => (
                        <li
                            key={incident.id}
                            className={`incident incident-${incident.severity}`}
                        >
                            <StatusIcon
                                status={
                                    incident.severity === 'critical'
                                        ? 'critical'
                                        : 'warning'
                                }
                            />
                            <div>
                                <p className="incident-title">
                                    {incident.ruleTitle ?? incident.checkName}:{' '}
                                    {incident.lastMessage}
                                </p>
                                <p className="incident-meta">
                                    {incident.severity === 'critical'
                                        ? 'Critical'
                                        : 'Warning'}{' '}
                                    incident · open since{' '}
                                    {ago(incident.openedAt, now)}
                                </p>
                            </div>
                        </li>
                    ))}
                </ul>
            )}

            <ul className="checks">
                {service.checks.map(check => (
                    <CheckRow
                        key={check.id}
                        check={check}
                        history={history}
                        historyKey={checkKey(service, check)}
                        now={now}
                    />
                ))}
            </ul>
        </article>
    )
}

/**
 * One line about the latest run. When the check has components, the chips below carry the
 * details, so the line just counts them instead of repeating their messages.
 */
const COMPONENT_NOUNS: Record<string, [string, string] | null> = {
    health: ['dependency', 'dependencies'],
    aiSpend: ['currency', 'currencies'],
    // Its components break the counts down by status code; the message already sums them up.
    aiGatewayErrors: null,
    // Its message names what isn't covered.
    cloudflareInventory: null,
    // Its message says which models are gone or retiring.
    modelAliases: null,
}

export function summarize(check: Check) {
    if (check.message === null) return 'Not run yet'
    const total = check.components.length
    const failing = check.components.filter(c => c.status === 'fail').length
    if (total === 0 || failing === 0) return check.message
    const nouns = COMPONENT_NOUNS[check.kind]
    if (nouns === null) return check.message
    const [one, many] = nouns ?? ['app', 'apps']
    return `${failing} of ${total} ${total === 1 ? one : many} failing`
}

function CheckRow({
    check,
    history,
    historyKey,
    now,
}: {
    check: Check
    history: History | undefined
    historyKey: string
    now: number
}) {
    const health = checkHealth(check)
    const state = statusOf(health)
    return (
        <li className={`check check-${state}`}>
            <span className="check-icon">
                <StatusIcon status={state} label={CHECK_LABELS[health]} />
            </span>
            <div className="check-name">
                <span className="check-title">{check.name}</span>
                <span className="check-kind">
                    {KIND_LABELS[check.kind] ?? check.kind} ·{' '}
                    {SCHEDULE_LABELS[check.every] ?? check.every}
                </span>
            </div>
            <span className="check-summary">{summarize(check)}</span>
            <span className="check-latency">
                {check.latencyMs !== null ? `${check.latencyMs} ms` : ''}
            </span>
            <span className="check-time">
                {check.lastRanAt !== null ? ago(check.lastRanAt, now) : ''}
            </span>
            {history ? (
                <UptimeBar history={history} checkKey={historyKey} />
            ) : (
                <UptimeSkeleton />
            )}
            {check.components.length > 0 && (
                <ul
                    // Chips with details (such as the model behind each alias) read best as a
                    // list, one per line, with the details lined up.
                    className={`components${check.components.some(c => c.detail) ? ' components-stacked' : ''}`}
                    aria-label={`${check.name} details`}
                >
                    {check.components.map(component => (
                        <ComponentChip
                            key={component.name}
                            component={component}
                        />
                    ))}
                </ul>
            )}
            {check.notices.length > 0 && (
                <ul
                    className="check-notices"
                    aria-label={`${check.name} notices`}
                >
                    {check.notices.map(notice => (
                        <li key={notice.id} className="check-notice">
                            <StatusIcon
                                status="notice"
                                size={14}
                                label="Notice"
                            />
                            <Link
                                to="/incidents/$incidentId"
                                params={{
                                    incidentId: String(
                                        notice.number ?? notice.id,
                                    ),
                                }}
                            >
                                {notice.title}
                            </Link>
                            <span className="check-notice-since">
                                for {duration(now - notice.openedAt)}
                            </span>
                        </li>
                    ))}
                </ul>
            )}
        </li>
    )
}

function ComponentChip({ component }: { component: Component }) {
    const failed = component.status === 'fail'
    return (
        <li className={`component ${failed ? 'component-failed' : ''}`}>
            <StatusIcon
                status={failed ? 'critical' : 'good'}
                size={12}
                label={failed ? 'Failing' : 'Healthy'}
            />
            <span className="component-name">{component.name}</span>
            {failed && component.message ? (
                <span className="component-detail">{component.message}</span>
            ) : component.detail ? (
                <span className="component-detail">{component.detail}</span>
            ) : (
                component.latencyMs !== undefined && (
                    <span className="component-detail">
                        {component.latencyMs} ms
                    </span>
                )
            )}
        </li>
    )
}
