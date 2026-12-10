import { keepPreviousData, useQuery } from '@tanstack/react-query'
import type { InferResponseType } from 'hono/client'
import type { Area } from '../shared/areas.ts'
import type { api } from './api.ts'
import type { HealthStatus } from './components/StatusIcon.tsx'
import { historyQuery, overviewQuery } from './queries.ts'

export type Overview = InferResponseType<typeof api.overview.$get, 200>
export type Service = Overview['services'][number]
export type Check = Service['checks'][number]
export type ServiceIncident = Service['incidents'][number]
export type History = InferResponseType<typeof api.history.$get, 200>

/**
 * The current status of everything. Every page and the navigation share this one query, so
 * they poll it once between them; the fastest interval asked for wins.
 */
export function useOverview(refetchInterval = 30_000) {
    return useQuery({ ...overviewQuery, refetchInterval })
}

/**
 * Runs and failures per check over a range, for the uptime bars. While another range loads,
 * the previous one stays on screen (`isPlaceholderData`), so the bars don't vanish and jump.
 */
export function useHistory(range: History['range']) {
    return useQuery({
        ...historyQuery(range),
        placeholderData: keepPreviousData,
    })
}

/**
 * The services with checks in an area, each cut down to those checks and their incidents,
 * with the status the area gives it.
 */
export function areaServices(overview: Overview, area: Area): Service[] {
    const members = overview.areas.find(entry => entry.id === area)?.services
    return (members ?? []).flatMap(member => {
        const service = overview.services.find(s => s.id === member.id)
        if (!service) return []
        const ids = new Set(member.checkIds)
        return [
            {
                ...service,
                status: member.status,
                checks: service.checks.filter(check => ids.has(check.id)),
                incidents: service.incidents.filter(incident =>
                    ids.has(incident.checkId),
                ),
            },
        ]
    })
}

export type AreaInfo = Overview['areas'][number]

/** An area's name, description, and status; undefined for an area the configuration lacks. */
export function areaInfo(
    overview: Overview | undefined,
    area: Area,
): AreaInfo | undefined {
    return overview?.areas.find(entry => entry.id === area)
}

export function areaStatus(overview: Overview | undefined, area: Area) {
    return areaInfo(overview, area)?.status
}

/**
 * Whether to show the AI cost graphs: there's a spend check (in the area, if one is given).
 * Instances without the AI spend checks never show them.
 */
export function hasCosts(overview: Overview, area?: Area) {
    const services = area ? areaServices(overview, area) : overview.services
    return services.some(service =>
        service.checks.some(check => check.kind === 'aiSpend'),
    )
}

/**
 * A check's health on the same scale as a service's: its open incident decides, and a failure
 * without one is only unconfirmed.
 */
export function checkHealth(check: Check): HealthStatus {
    if (check.incident === 'critical') return 'down'
    if (check.incident === 'warning') return 'degraded'
    if (check.status === 'down') return 'unconfirmed'
    return check.status
}

export const CHECK_LABELS: Record<HealthStatus, string> = {
    up: 'Passing',
    unconfirmed: 'Failed, not confirmed yet',
    degraded: 'Warning incident open',
    down: 'Critical incident open',
    unknown: 'Not run yet',
}

/** The key a check's history is stored under. */
export function checkKey(service: Service, check: Check) {
    return `${service.id}/${check.id}`
}
