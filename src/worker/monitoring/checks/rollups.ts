import { type CheckOptions, defineCheck } from '../definitions.ts'
import { maintainHistory } from '../rollups.ts'
import type { CheckKind } from './types.ts'

export type HistoryParams = {
    /** Days raw check results are kept. The dashboard reads them for the last 24 hours. */
    keepRawDays: number
    /** Days hourly rollups are kept. Daily rollups are kept indefinitely. */
    keepHourlyDays: number
}

const count = (n: number, one: string, many = `${one}s`) =>
    `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`

/**
 * Sauron's own data maintenance, run as a check so a failure shows on the dashboard and
 * alerts like any other: rolls up complete days of check results into hourly and daily
 * summaries, then prunes raw results and hourly rollups past their retention.
 */
export const historyKind: CheckKind<HistoryParams> = {
    async run(params, { env, now }) {
        const result = await maintainHistory(env.DB, { now, ...params })
        const parts = [
            result.rolledUp.length > 0
                ? `Rolled up ${result.rolledUp.length === 1 ? result.rolledUp[0] : `${result.rolledUp.length} days`} (${count(result.rolledUpResults, 'result')})`
                : 'Nothing to roll up',
            result.deletedResults > 0 &&
                `deleted ${count(result.deletedResults, 'result')} older than ${params.keepRawDays} days`,
            result.deletedHourly > 0 &&
                `deleted ${count(result.deletedHourly, 'hourly rollup')} older than ${params.keepHourlyDays} days`,
        ].filter(Boolean)
        return {
            status: 'pass',
            message: parts.join('; '),
            metrics: {
                daysRolledUp: result.rolledUp.length,
                resultsRolledUp: result.rolledUpResults,
                resultsDeleted: result.deletedResults,
                hourlyRollupsDeleted: result.deletedHourly,
            },
        }
    },
}

export function history(
    id: string,
    options: Partial<HistoryParams> & CheckOptions,
) {
    const { keepRawDays = 14, keepHourlyDays = 365, ...check } = options
    if (keepRawDays < 2)
        // The dashboard reads raw results for the last 24 hours, and a day is only rolled up
        // once it's complete.
        throw new Error(`${id}: keepRawDays must be at least 2`)
    return defineCheck(id, 'history', { keepRawDays, keepHourlyDays }, check)
}
