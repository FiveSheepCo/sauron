import type { CheckOutcome, CheckStatus } from './checks/types.ts'
import { type Duration, durationMs, isDuration } from './duration.ts'

/**
 * Conditions decide whether a check's recent results should fire an alert.
 *
 * They are plain, serializable data built with the helpers below, and interpreted by the
 * evaluators further down. That keeps them easy to test, and lets them be stored and edited
 * through an API later. To add a condition: add it to this union, add a helper, an evaluator,
 * a description, and validation. The compiler points out anything missing.
 */
export type Condition =
    | { type: 'consecutiveFailures'; count: number }
    | { type: 'failureRate'; within: Duration; above: number; minRuns: number }
    | { type: 'metric'; metric: string; above?: number; below?: number }
    | { type: 'anyOf'; conditions: Condition[] }
    | { type: 'allOf'; conditions: Condition[] }
    | { type: 'not'; condition: Condition }

type ConditionOf<T extends Condition['type']> = Extract<Condition, { type: T }>

// Helpers

/** The check failed at least `count` times in a row. */
export function consecutiveFailures(count: number): Condition {
    return { type: 'consecutiveFailures', count }
}

/** More than `above` (0..1) of the runs within the window failed, given at least `minRuns` runs. */
export function failureRate(options: {
    within: Duration
    above: number
    minRuns?: number
}): Condition {
    return { type: 'failureRate', minRuns: 1, ...options }
}

/** A metric of the latest run is above and/or below a threshold. */
export function metric(
    name: string,
    bounds: { above?: number; below?: number },
): Condition {
    return { type: 'metric', metric: name, ...bounds }
}

/** Fires when any of the conditions fires. */
export function anyOf(...conditions: Condition[]): Condition {
    return { type: 'anyOf', conditions }
}

/** Fires when all of the conditions fire. */
export function allOf(...conditions: Condition[]): Condition {
    return { type: 'allOf', conditions }
}

/** Fires when the condition doesn't. */
export function not(condition: Condition): Condition {
    return { type: 'not', condition }
}

// Evaluation

export type HistoryEntry = {
    ranAt: number
    status: CheckStatus
}

export type EvaluationContext = {
    now: number
    /** The run that just finished. */
    outcome: CheckOutcome
    /** Counts including the run that just finished. */
    consecutiveFailures: number
    consecutivePasses: number
    /** Runs within the last `ms` milliseconds, including the latest. Loaded only when needed. */
    history(ms: number): Promise<HistoryEntry[]>
}

type Evaluators = {
    [T in Condition['type']]: (
        condition: ConditionOf<T>,
        context: EvaluationContext,
    ) => boolean | Promise<boolean>
}

const evaluators: Evaluators = {
    consecutiveFailures: (condition, context) =>
        context.consecutiveFailures >= condition.count,

    failureRate: async (condition, context) => {
        const runs = await context.history(durationMs(condition.within))
        if (runs.length < condition.minRuns) return false
        const failures = runs.filter(run => run.status === 'fail').length
        return failures / runs.length > condition.above
    },

    metric: (condition, context) => {
        const value = context.outcome.metrics?.[condition.metric]
        if (value === undefined) return false
        return (
            (condition.above !== undefined && value > condition.above) ||
            (condition.below !== undefined && value < condition.below)
        )
    },

    anyOf: async (condition, context) => {
        for (const inner of condition.conditions) {
            if (await evaluate(inner, context)) return true
        }
        return false
    },

    allOf: async (condition, context) => {
        for (const inner of condition.conditions) {
            if (!(await evaluate(inner, context))) return false
        }
        return condition.conditions.length > 0
    },

    not: async (condition, context) =>
        !(await evaluate(condition.condition, context)),
}

export async function evaluate(
    condition: Condition,
    context: EvaluationContext,
): Promise<boolean> {
    const evaluator = evaluators[condition.type] as (
        condition: Condition,
        context: EvaluationContext,
    ) => boolean | Promise<boolean>
    return await evaluator(condition, context)
}

// Descriptions, for the dashboard and alert emails

export function describeCondition(condition: Condition): string {
    switch (condition.type) {
        case 'consecutiveFailures':
            return condition.count === 1
                ? 'failed'
                : `failed ${condition.count} times in a row`
        case 'failureRate':
            return `more than ${Math.round(condition.above * 100)}% of runs failed within ${condition.within}`
        case 'metric': {
            const parts: string[] = []
            if (condition.above !== undefined)
                parts.push(`above ${condition.above}`)
            if (condition.below !== undefined)
                parts.push(`below ${condition.below}`)
            return `${condition.metric} ${parts.join(' or ')}`
        }
        case 'anyOf':
            return condition.conditions.map(describeCondition).join(', or ')
        case 'allOf':
            return condition.conditions.map(describeCondition).join(', and ')
        case 'not':
            return `not (${describeCondition(condition.condition)})`
    }
}

// Validation

export function validateCondition(
    condition: Condition,
    path: string,
): string[] {
    switch (condition.type) {
        case 'consecutiveFailures':
            return Number.isInteger(condition.count) && condition.count >= 1
                ? []
                : [
                      `${path}: consecutiveFailures needs a whole number of at least 1`,
                  ]
        case 'failureRate': {
            const errors: string[] = []
            if (!isDuration(condition.within))
                errors.push(`${path}: invalid duration "${condition.within}"`)
            if (!(condition.above >= 0 && condition.above < 1))
                errors.push(
                    `${path}: failureRate "above" must be between 0 and 1`,
                )
            if (
                !(Number.isInteger(condition.minRuns) && condition.minRuns >= 1)
            )
                errors.push(
                    `${path}: failureRate "minRuns" must be a whole number of at least 1`,
                )
            return errors
        }
        case 'metric':
            return condition.above === undefined &&
                condition.below === undefined
                ? [
                      `${path}: metric "${condition.metric}" needs "above" or "below"`,
                  ]
                : []
        case 'anyOf':
        case 'allOf':
            return condition.conditions.length === 0
                ? [`${path}: ${condition.type} needs at least one condition`]
                : condition.conditions.flatMap((inner, i) =>
                      validateCondition(
                          inner,
                          `${path}.${condition.type}[${i}]`,
                      ),
                  )
        case 'not':
            return validateCondition(condition.condition, `${path}.not`)
    }
}
