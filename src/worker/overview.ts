import type { Area, AreaDefinition } from '../shared/areas.ts'
import type { CheckComponent } from './monitoring/checks/types.ts'
import type { Monitoring } from './monitoring/config.ts'
import type { Severity } from './monitoring/definitions.ts'
import type { Store } from './monitoring/store.ts'

/**
 * - `up`: every check that ran passed, and nothing is open.
 * - `unconfirmed`: a check failed, but not yet often enough for its rules to open an incident.
 * - `degraded`: an incident is open (a rule confirmed the problem).
 * - `down`: an outage: a critical incident, or incidents on more than one check.
 * - `unknown`: nothing has run yet.
 */
export type HealthStatus =
    | 'up'
    | 'unconfirmed'
    | 'degraded'
    | 'down'
    | 'unknown'

export type CheckOverview = {
    id: string
    name: string
    kind: string
    every: string
    status: 'up' | 'down' | 'unknown'
    message: string | null
    latencyMs: number | null
    lastRanAt: number | null
    statusSince: number | null
    /** The parts the check looked at individually, such as each dependency. */
    components: CheckComponent[]
    /**
     * Severity of its open incident (the worse one, if several rules fired); null when none is
     * open. Notices don't count: they're listed in `notices` instead.
     */
    incident: Exclude<Severity, 'notice'> | null
    /** Open notices: lasting conditions worth knowing about that don't affect its status. */
    notices: NoticeOverview[]
    /** Numbers from the latest run, such as spend as a share of proceeds. */
    metrics: Record<string, number>
    /** The dashboard areas it's shown in. */
    areas: Area[]
}

export type NoticeOverview = {
    id: string
    /** Its number (#12); null only for one saved before numbers existed. */
    number: number | null
    /** The rule's title, or its ID when it has none. */
    title: string
    openedAt: number
    lastMessage: string
}

/** An open incident of severity critical or warning; notices are listed with their check. */
export type IncidentOverview = {
    id: string
    /** Its number (#12); null only for one saved before numbers existed. */
    number: number | null
    checkId: string
    checkName: string
    ruleId: string
    /** What the rule says is wrong, when it names the problem itself. */
    ruleTitle: string | null
    severity: Exclude<Severity, 'notice'>
    /**
     * Whether its rule sends notifications. Quiet incidents (such as a provider's API being
     * down) make their service degraded but don't count towards an outage.
     */
    notify: boolean
    openedAt: number
    lastMessage: string
}

export type ServiceOverview = {
    id: string
    name: string
    description: string | null
    status: HealthStatus
    checks: CheckOverview[]
    incidents: IncidentOverview[]
}

/** One service as an area sees it: only its checks in that area, and their incidents. */
export type AreaServiceOverview = {
    id: string
    status: HealthStatus
    /** IDs of the service's checks shown in the area. */
    checkIds: string[]
}

export type AreaOverview = {
    id: Area
    name: string
    description: string | null
    /** What the status page counts: whole services, or single checks (websites). */
    counts: 'services' | 'checks'
    status: HealthStatus
    services: AreaServiceOverview[]
}

export type Overview = {
    generatedAt: number
    status: HealthStatus
    services: ServiceOverview[]
    /** Every area, in display order, with the services that have checks in it. */
    areas: AreaOverview[]
}

/** Current status of every service, from the stored check states and open incidents. */
export async function buildOverview(
    monitoring: Monitoring,
    store: Store,
    now = Date.now(),
): Promise<Overview> {
    const [states, incidents] = await Promise.all([
        store.getStates(),
        store.getActiveIncidents(),
    ])
    const stateByKey = new Map(states.map(state => [state.checkKey, state]))
    const openAll = incidents.filter(incident => incident.status === 'open')
    // Notices never make anything degraded; they're shown with their check instead.
    const open = openAll.filter(
        (
            incident,
        ): incident is typeof incident & {
            severity: Exclude<Severity, 'notice'>
        } => incident.severity !== 'notice',
    )

    const services = monitoring.config.services.map(
        (service): ServiceOverview => {
            const checks = monitoring.checks.filter(
                check => check.serviceId === service.id,
            )
            const checkOverviews = checks.map((check): CheckOverview => {
                const state = stateByKey.get(check.key)
                const severities = open
                    .filter(incident => incident.checkKey === check.key)
                    .map(incident => incident.severity)
                return {
                    id: check.checkId,
                    name: check.name,
                    kind: check.kind,
                    every: check.every,
                    status: state
                        ? state.status === 'pass'
                            ? 'up'
                            : 'down'
                        : 'unknown',
                    message: state?.lastMessage ?? null,
                    latencyMs: state?.lastLatencyMs ?? null,
                    lastRanAt: state?.lastRanAt ?? null,
                    statusSince: state?.statusSince ?? null,
                    components: state?.lastComponents ?? [],
                    incident: severities.includes('critical')
                        ? 'critical'
                        : (severities[0] ?? null),
                    metrics: state?.lastMetrics ?? {},
                    areas: check.areas,
                    notices: openAll
                        .filter(
                            incident =>
                                incident.checkKey === check.key &&
                                incident.severity === 'notice',
                        )
                        .map(incident => ({
                            id: incident.id,
                            number: incident.number ?? null,
                            title:
                                check.rules.find(
                                    rule => rule.id === incident.ruleId,
                                )?.title ?? incident.ruleId,
                            openedAt: incident.openedAt,
                            lastMessage: incident.lastMessage,
                        })),
                }
            })
            const serviceIncidents = open
                .filter(incident => incident.serviceId === service.id)
                .map((incident): IncidentOverview => {
                    const check = checks.find(
                        candidate => candidate.key === incident.checkKey,
                    )
                    const rule = check?.rules.find(
                        candidate => candidate.id === incident.ruleId,
                    )
                    return {
                        id: incident.id,
                        number: incident.number ?? null,
                        checkId: check?.checkId ?? incident.checkKey,
                        checkName: check?.name ?? incident.checkKey,
                        ruleId: incident.ruleId,
                        ruleTitle: rule?.title ?? null,
                        severity: incident.severity,
                        notify: rule?.notify ?? true,
                        openedAt: incident.openedAt,
                        lastMessage: incident.lastMessage,
                    }
                })
                .sort((a, b) => b.openedAt - a.openedAt)

            return {
                id: service.id,
                name: service.name,
                description: service.description ?? null,
                status: serviceStatus(checkOverviews, serviceIncidents),
                checks: checkOverviews,
                incidents: serviceIncidents,
            }
        },
    )

    return {
        generatedAt: now,
        status: overallStatus(services.map(service => service.status)),
        services,
        areas: monitoring.areas.map(area => areaOverview(area, services)),
    }
}

/** An area's status counts only the checks shown in it, and their incidents. */
function areaOverview(
    { id: area, name, description, counts }: AreaDefinition,
    services: ServiceOverview[],
): AreaOverview {
    const members = services.flatMap((service): AreaServiceOverview[] => {
        const checks = service.checks.filter(check =>
            check.areas.includes(area),
        )
        if (checks.length === 0) return []
        const ids = new Set(checks.map(check => check.id))
        const incidents = service.incidents.filter(incident =>
            ids.has(incident.checkId),
        )
        return [
            {
                id: service.id,
                status: serviceStatus(checks, incidents),
                checkIds: [...ids],
            },
        ]
    })
    return {
        id: area,
        name,
        description: description ?? null,
        counts: counts ?? 'services',
        status: overallStatus(members.map(member => member.status)),
        services: members,
    }
}

/**
 * Only incidents, which a rule opened after confirming the problem, make a service degraded
 * or down; a check that just failed makes it `unconfirmed` until then. Quiet incidents (rules
 * that don't notify) count as degraded at most: several of them usually share one outside
 * cause, such as Apple's API being down, not an outage of the service.
 */
function serviceStatus(
    checks: CheckOverview[],
    incidents: IncidentOverview[],
): HealthStatus {
    const failingChecks = new Set(
        incidents
            .filter(incident => incident.notify)
            .map(incident => incident.checkId),
    )
    if (
        incidents.some(incident => incident.severity === 'critical') ||
        failingChecks.size > 1
    )
        return 'down'
    if (incidents.length > 0) return 'degraded'
    if (checks.some(check => check.status === 'down')) return 'unconfirmed'
    // A check that hasn't run yet (a new daily check, say) says nothing either way.
    const ran = checks.filter(check => check.status !== 'unknown')
    if (ran.length > 0 && ran.every(check => check.status === 'up')) return 'up'
    return 'unknown'
}

function overallStatus(statuses: HealthStatus[]): HealthStatus {
    if (statuses.includes('down')) return 'down'
    if (statuses.includes('degraded')) return 'degraded'
    if (statuses.includes('unconfirmed')) return 'unconfirmed'
    // "Waiting" only while no service has results yet.
    const known = statuses.filter(status => status !== 'unknown')
    if (known.length > 0 && known.every(status => status === 'up')) return 'up'
    return 'unknown'
}
