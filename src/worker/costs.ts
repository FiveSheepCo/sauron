import type { AiSpendParams } from './monitoring/checks/spend.ts'
import type { Monitoring } from './monitoring/config.ts'
import { addDays, costSeries, latestSalesDay } from './monitoring/spend.ts'

export type CostDay = {
    date: string
    /** Null before Sauron's first OpenRouter import for the service's keys (no data, not no spend). */
    spendUsd: number | null
    proceedsUsd: number
}

export type MonthTotal = {
    month: string
    spendUsd: number
    proceedsUsd: number
    complete: boolean
}

export type ServiceCosts = {
    serviceId: string
    serviceName: string
    /** Daily spend and proceeds, oldest first, ending on the newest imported sales day. */
    days: CostDay[]
    /** This month and last month (calendar months, UTC). */
    months: MonthTotal[]
}

export type Costs = {
    /** Newest App Store report day; the series end there, so both sides cover the same days. */
    through: string | null
    services: ServiceCosts[]
    credits: {
        remainingUsd: number
        runwayDays: number | null
        checkedAt: number
    } | null
}

const round = (value: number) => Math.round(value * 100) / 100

/** Spend and proceeds per AI service (every `aiSpend` check), for the dashboard's graphs. */
export async function buildCosts(
    monitoring: Monitoring,
    db: D1Database,
    daysShown = 60,
): Promise<Costs> {
    const through = await latestSalesDay(db)
    const credits = await latestCredits(monitoring, db)
    if (!through) return { through, services: [], credits }

    const lastMonthStart = `${addDays(`${through.slice(0, 7)}-01`, -1).slice(0, 7)}-01`
    const from = [
        addDays(through, -(daysShown - 1)),
        lastMonthStart,
    ].sort()[0] as string

    const services = await Promise.all(
        monitoring.checks
            .filter(check => check.kind === 'aiSpend')
            .map(async (check): Promise<ServiceCosts> => {
                const params = check.params as AiSpendParams
                const series = await costSeries(db, {
                    keyHashes: params.keyHashes,
                    appBundleIds: params.appBundleIds,
                    from,
                    to: through,
                })
                const firstImport = await db
                    .prepare(
                        'SELECT MIN(date) AS date FROM openrouter_usage_days WHERE key_hash IN (SELECT value FROM json_each(?))',
                    )
                    .bind(JSON.stringify(params.keyHashes))
                    .first<{ date: string | null }>()
                const days = series.days.map(
                    (day): CostDay =>
                        firstImport?.date && day.date >= firstImport.date
                            ? day
                            : { ...day, spendUsd: null },
                )
                const months = [
                    lastMonthStart.slice(0, 7),
                    through.slice(0, 7),
                ].map((month): MonthTotal => {
                    const inMonth = days.filter(day =>
                        day.date.startsWith(month),
                    )
                    return {
                        month,
                        spendUsd: round(
                            inMonth.reduce(
                                (sum, day) => sum + (day.spendUsd ?? 0),
                                0,
                            ),
                        ),
                        proceedsUsd: round(
                            inMonth.reduce(
                                (sum, day) => sum + day.proceedsUsd,
                                0,
                            ),
                        ),
                        complete: month !== through.slice(0, 7),
                    }
                })
                return {
                    serviceId: check.serviceId,
                    serviceName: check.serviceName,
                    days: days.slice(-daysShown),
                    months,
                }
            }),
    )
    return { through, services, credits }
}

/** The latest result of the OpenRouter credits check, if there is one. */
async function latestCredits(
    monitoring: Monitoring,
    db: D1Database,
): Promise<Costs['credits']> {
    const check = monitoring.checks.find(
        candidate => candidate.kind === 'openRouterCredits',
    )
    if (!check) return null
    const row = await db
        .prepare(
            "SELECT ran_at, metrics FROM check_results WHERE check_key = ? AND status = 'pass' ORDER BY ran_at DESC LIMIT 1",
        )
        .bind(check.key)
        .first<{ ran_at: number; metrics: string | null }>()
    if (!row?.metrics) return null
    const metrics = JSON.parse(row.metrics) as {
        remainingUsd?: number
        runwayDays?: number
    }
    if (metrics.remainingUsd === undefined) return null
    return {
        remainingUsd: metrics.remainingUsd,
        runwayDays:
            metrics.runwayDays !== undefined && metrics.runwayDays < 9999
                ? metrics.runwayDays
                : null,
        checkedAt: row.ran_at,
    }
}
