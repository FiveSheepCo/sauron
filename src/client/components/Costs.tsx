import { useQuery } from '@tanstack/react-query'
import type { InferResponseType } from 'hono/client'
import {
    Bar,
    CartesianGrid,
    ComposedChart,
    Legend,
    Line,
    ResponsiveContainer,
    Tooltip,
    XAxis,
    YAxis,
} from 'recharts'
import type { api } from '../api.ts'
import { costsQuery } from '../queries.ts'
import { PanelSkeleton } from './Skeleton.tsx'

type Costs = InferResponseType<typeof api.costs.$get, 200>
type ServiceCosts = Costs['services'][number]

const money = (value: number) =>
    value >= 100 ? `$${Math.round(value)}` : `$${value.toFixed(2)}`
const share = (spend: number, proceeds: number) =>
    proceeds > 0
        ? `${Math.round((spend / proceeds) * 100)}%`
        : spend > 0
          ? '—'
          : '0%'
const shortDate = (date: string) =>
    new Date(`${date}T00:00:00Z`).toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
        timeZone: 'UTC',
    })
const monthName = (month: string) =>
    new Date(`${month}-01T00:00:00Z`).toLocaleDateString(undefined, {
        month: 'long',
        timeZone: 'UTC',
    })

/** AI spend next to App Store proceeds, per AI service. */
export function Costs() {
    const costs = useQuery(costsQuery)

    if (costs.isPending) return <PanelSkeleton rows={2} />
    if (costs.isError || costs.data.services.length === 0) return null
    const { services, credits, through } = costs.data

    return (
        <section className="costs" aria-labelledby="costs-heading">
            <header className="costs-header">
                <h2 id="costs-heading">AI spend vs proceeds</h2>
                <p className="costs-meta">
                    Through {through && shortDate(through)}, the newest App
                    Store report
                    {credits && (
                        <>
                            {' '}
                            · OpenRouter credit {money(credits.remainingUsd)}
                            {credits.runwayDays !== null && (
                                <>, about {credits.runwayDays} days left</>
                            )}
                        </>
                    )}
                </p>
            </header>
            <div className="costs-grid">
                {services.map(service => (
                    <ServiceCostCard key={service.serviceId} costs={service} />
                ))}
            </div>
            <p className="costs-footnote">
                Proceeds are Apple's developer proceeds, converted to US dollars
                with the latest daily rates (
                <a
                    href="https://www.exchangerate-api.com"
                    target="_blank"
                    rel="noreferrer"
                >
                    Rates By Exchange Rate API
                </a>
                ), with subscriptions spread evenly over their period.
            </p>
        </section>
    )
}

function ServiceCostCard({ costs }: { costs: ServiceCosts }) {
    const last30 = costs.days.slice(-30)
    const spend = last30.reduce((sum, day) => sum + (day.spendUsd ?? 0), 0)
    const proceeds = last30.reduce((sum, day) => sum + day.proceedsUsd, 0)

    return (
        <article className="cost-card">
            <header className="cost-card-header">
                <h3>{costs.serviceName}</h3>
                <span className="cost-share">
                    {share(spend, proceeds)} of proceeds
                </span>
            </header>

            <dl className="cost-stats">
                <div>
                    <dt>Spend, 30 days</dt>
                    <dd>{money(spend)}</dd>
                </div>
                <div>
                    <dt>Proceeds, 30 days</dt>
                    <dd>{money(proceeds)}</dd>
                </div>
                {costs.months.map(month => (
                    <div key={month.month}>
                        <dt>
                            {monthName(month.month)}
                            {!month.complete && ' so far'}
                        </dt>
                        <dd>
                            {money(month.spendUsd)}{' '}
                            <span className="cost-of">
                                of {money(month.proceedsUsd)}
                            </span>
                        </dd>
                    </div>
                ))}
            </dl>

            <div className="cost-chart">
                <ResponsiveContainer width="100%" height={180}>
                    <ComposedChart
                        data={costs.days}
                        margin={{ top: 8, right: 4, bottom: 0, left: -12 }}
                    >
                        <CartesianGrid
                            vertical={false}
                            stroke="var(--divider)"
                        />
                        <XAxis
                            dataKey="date"
                            tickFormatter={shortDate}
                            tick={{ fill: 'var(--ink-muted)', fontSize: 11 }}
                            tickLine={false}
                            axisLine={{ stroke: 'var(--divider)' }}
                            minTickGap={24}
                        />
                        <YAxis
                            tickFormatter={value => `$${value}`}
                            tick={{ fill: 'var(--ink-muted)', fontSize: 11 }}
                            tickLine={false}
                            axisLine={false}
                            width={48}
                        />
                        <Tooltip
                            cursor={{ fill: 'var(--surface-muted)' }}
                            contentStyle={{
                                background: 'var(--surface)',
                                border: '1px solid var(--border)',
                                borderRadius: 8,
                                fontSize: 12,
                                color: 'var(--ink)',
                            }}
                            labelFormatter={label => shortDate(String(label))}
                            formatter={(value, name) => [
                                value === null || value === undefined
                                    ? 'not recorded'
                                    : money(Number(value)),
                                name,
                            ]}
                        />
                        <Legend
                            iconSize={10}
                            wrapperStyle={{
                                fontSize: 12,
                                color: 'var(--ink-secondary)',
                            }}
                        />
                        <Bar
                            dataKey="spendUsd"
                            name="AI spend"
                            fill="var(--series-spend)"
                            radius={[3, 3, 0, 0]}
                            maxBarSize={14}
                        />
                        <Line
                            dataKey="proceedsUsd"
                            name="Proceeds"
                            type="linear"
                            stroke="var(--series-proceeds)"
                            strokeWidth={2}
                            dot={false}
                        />
                    </ComposedChart>
                </ResponsiveContainer>
            </div>
        </article>
    )
}
