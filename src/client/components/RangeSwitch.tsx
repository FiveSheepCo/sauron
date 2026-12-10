import { useState } from 'react'
import { RANGE_LABELS } from './UptimeBar.tsx'

export type Range = keyof typeof RANGE_LABELS

const RANGE_KEY = 'sauron.historyRange'

const SHORT_LABELS: Record<Range, string> = {
    '24h': '24 hours',
    '30d': '30 days',
    '90d': '90 days',
}

/** The range chosen last in this browser, or the default. */
export function storedRange(): Range {
    try {
        const value = localStorage.getItem(RANGE_KEY)
        if (value && value in RANGE_LABELS) return value as Range
    } catch {
        // Storage blocked: fall back to the default.
    }
    return '24h'
}

/** The history range, the same on every page and remembered in this browser when possible. */
export function useRange() {
    const [range, setRange] = useState<Range>(storedRange)
    const choose = (next: Range) => {
        setRange(next)
        try {
            localStorage.setItem(RANGE_KEY, next)
        } catch {
            // Not remembered, which is fine.
        }
    }
    return [range, choose] as const
}

export function RangeSwitch({
    range,
    onChange,
}: {
    range: Range
    onChange: (range: Range) => void
}) {
    return (
        <fieldset className="segmented">
            <legend className="visually-hidden">History shown</legend>
            {(Object.keys(RANGE_LABELS) as Range[]).map(option => (
                <label key={option} className="segmented-option">
                    <input
                        type="radio"
                        name="history-range"
                        value={option}
                        checked={range === option}
                        onChange={() => onChange(option)}
                    />
                    <span>{SHORT_LABELS[option]}</span>
                </label>
            ))}
        </fieldset>
    )
}
