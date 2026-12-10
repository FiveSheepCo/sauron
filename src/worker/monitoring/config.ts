import {
    type Area,
    type AreaDefinition,
    DEFAULT_AREAS,
    validateAreas,
} from '../../shared/areas.ts'
import { CHECK_KINDS, type CheckKindName } from './checks/index.ts'
import { type Condition, validateCondition } from './conditions.ts'
import type {
    AlertSettings,
    CheckDefinition,
    NotificationChannel,
    Rule,
    ServiceDefinition,
    Severity,
} from './definitions.ts'
import { type Duration, durationMs, isDuration } from './duration.ts'
import { SCHEDULE_NAMES, type Schedule } from './schedules.ts'

export type MonitoringConfig = {
    /** Linked from alert emails. */
    dashboardUrl: string
    /**
     * The dashboard's sections, in navigation order (default: one "Services" area). A
     * service without an `area` goes in the first.
     */
    areas?: AreaDefinition[]
    /** Settings every check starts from. */
    defaults: Required<AlertSettings>
    notify: NotificationChannel[]
    services: ServiceDefinition[]
}

export type ResolvedRule = {
    id: string
    when: Condition
    severity: Severity
    title?: string
    resolveAfter: number
    remindEveryMs: number | null
    /** Whether the rule's incidents send notifications. */
    notify: boolean
}

/** A check with every setting filled in from its service and the global defaults. */
export type ResolvedCheck = {
    /** `<service>/<check>`: the key its history is stored under. */
    key: string
    serviceId: string
    serviceName: string
    checkId: string
    name: string
    kind: CheckKindName
    params: unknown
    every: Schedule
    /** Where the dashboard shows it; never empty. */
    areas: Area[]
    timeoutMs: number
    rules: ResolvedRule[]
}

export type Monitoring = {
    config: MonitoringConfig
    /** The configured areas, or the default ones. */
    areas: AreaDefinition[]
    checks: ResolvedCheck[]
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/

/**
 * Validates the monitoring configuration and fills in every check's settings.
 * Throws with a list of every problem found.
 */
export function defineMonitoring(config: MonitoringConfig): Monitoring {
    const errors: string[] = []
    const checks: ResolvedCheck[] = []
    const areas = config.areas ?? DEFAULT_AREAS
    const areaIds = new Set(areas.map(area => area.id))
    const isArea = (area: string) => areaIds.has(area)
    const defaultArea = areas[0]?.id ?? 'services'

    errors.push(...validateAreas(areas))
    errors.push(...validateSettings(config.defaults, 'defaults'))
    if (config.defaults.rules.length === 0) {
        errors.push('defaults: needs at least one rule')
    }
    if (config.notify.length === 0) {
        errors.push('notify: needs at least one channel')
    }
    for (const [i, channel] of config.notify.entries()) {
        if (channel.to.length === 0)
            errors.push(`notify[${i}]: needs at least one recipient`)
    }

    const serviceIds = new Set<string>()
    for (const service of config.services) {
        const servicePath = `services.${service.id}`
        if (!ID_PATTERN.test(service.id))
            errors.push(`${servicePath}: invalid ID`)
        if (serviceIds.has(service.id))
            errors.push(`${servicePath}: duplicate service ID`)
        serviceIds.add(service.id)
        errors.push(...validateSettings(service, servicePath))
        if (service.area !== undefined && !isArea(service.area))
            errors.push(`${servicePath}: unknown area "${service.area}"`)

        const checkIds = new Set<string>()
        for (const check of service.checks) {
            const path = `${servicePath}.${check.id}`
            if (!ID_PATTERN.test(check.id)) errors.push(`${path}: invalid ID`)
            if (checkIds.has(check.id))
                errors.push(`${path}: duplicate check ID`)
            checkIds.add(check.id)
            if (!(check.kind in CHECK_KINDS))
                errors.push(`${path}: unknown kind "${check.kind}"`)
            if (!SCHEDULE_NAMES.includes(check.every))
                errors.push(`${path}: unknown schedule "${check.every}"`)
            errors.push(...validateSettings(check, path))
            if (check.areas !== undefined) {
                if (check.areas.length === 0)
                    errors.push(`${path}: areas can't be empty`)
                for (const area of check.areas)
                    if (!isArea(area))
                        errors.push(`${path}: unknown area "${area}"`)
            }

            checks.push(
                resolveCheck(config.defaults, service, check, defaultArea),
            )
        }
    }

    if (errors.length > 0) {
        throw new Error(
            `Invalid monitoring configuration:\n- ${errors.join('\n- ')}`,
        )
    }
    return { config, areas, checks }
}

function resolveCheck(
    defaults: Required<AlertSettings>,
    service: ServiceDefinition,
    check: CheckDefinition,
    defaultArea: Area,
): ResolvedCheck {
    // The most specific level that sets a value wins.
    const pick = <K extends keyof AlertSettings>(key: K) =>
        (check[key] !== undefined
            ? check[key]
            : service[key] !== undefined
              ? service[key]
              : defaults[key]) as Required<AlertSettings>[K]

    const resolveAfter = pick('resolveAfter')
    const remindEvery = pick('remindEvery')
    return {
        key: `${service.id}/${check.id}`,
        serviceId: service.id,
        serviceName: service.name,
        checkId: check.id,
        name: check.name ?? check.id,
        kind: check.kind,
        params: check.params,
        every: check.every,
        areas: check.areas ?? [service.area ?? defaultArea],
        timeoutMs: durationMs(pick('timeout')),
        rules: pick('rules').map(rule =>
            resolveRule(rule, resolveAfter, remindEvery),
        ),
    }
}

function resolveRule(
    rule: Rule,
    resolveAfter: number,
    remindEvery: Duration | null,
): ResolvedRule {
    // A notice is a lasting condition, not something to chase every day.
    const remind =
        rule.remindEvery !== undefined
            ? rule.remindEvery
            : rule.severity === 'notice'
              ? null
              : remindEvery
    return {
        id: rule.id,
        when: rule.when,
        severity: rule.severity,
        ...(rule.title !== undefined && { title: rule.title }),
        resolveAfter: rule.resolveAfter ?? resolveAfter,
        remindEveryMs: remind === null ? null : durationMs(remind),
        notify: rule.notify ?? true,
    }
}

function validateSettings(settings: AlertSettings, path: string): string[] {
    const errors: string[] = []
    if (settings.timeout !== undefined && !isDuration(settings.timeout)) {
        errors.push(`${path}: invalid timeout "${settings.timeout}"`)
    }
    if (settings.remindEvery != null && !isDuration(settings.remindEvery)) {
        errors.push(`${path}: invalid remindEvery "${settings.remindEvery}"`)
    }
    if (
        settings.resolveAfter !== undefined &&
        !(Number.isInteger(settings.resolveAfter) && settings.resolveAfter >= 1)
    ) {
        errors.push(
            `${path}: resolveAfter must be a whole number of at least 1`,
        )
    }
    const ruleIds = new Set<string>()
    for (const rule of settings.rules ?? []) {
        const rulePath = `${path}.rules.${rule.id}`
        if (!ID_PATTERN.test(rule.id)) errors.push(`${rulePath}: invalid ID`)
        if (ruleIds.has(rule.id)) errors.push(`${rulePath}: duplicate rule ID`)
        ruleIds.add(rule.id)
        errors.push(...validateCondition(rule.when, rulePath))
        if (rule.remindEvery != null && !isDuration(rule.remindEvery)) {
            errors.push(
                `${rulePath}: invalid remindEvery "${rule.remindEvery}"`,
            )
        }
        if (
            rule.resolveAfter !== undefined &&
            !(Number.isInteger(rule.resolveAfter) && rule.resolveAfter >= 1)
        ) {
            errors.push(
                `${rulePath}: resolveAfter must be a whole number of at least 1`,
            )
        }
    }
    return errors
}
