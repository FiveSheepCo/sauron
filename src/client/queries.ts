import {
    infiniteQueryOptions,
    QueryClient,
    queryOptions,
} from '@tanstack/react-query'
import type { Area } from '../shared/areas.ts'
import { api, unwrap } from './api.ts'

/**
 * Every query the dashboard makes, defined once, so pages and the router's prefetching (on
 * hovering a link) share the same keys and settings.
 */
export const queryClient = new QueryClient({
    defaultOptions: {
        queries: {
            // The dashboard polls; keep data fresh without hammering the API.
            refetchInterval: 30_000,
            staleTime: 15_000,
        },
    },
})

export const overviewQuery = queryOptions({
    queryKey: ['overview'],
    queryFn: () => unwrap(api.overview.$get()),
})

export type HistoryRange = '24h' | '30d' | '90d'

export const historyQuery = (range: HistoryRange) =>
    queryOptions({
        queryKey: ['history', range],
        queryFn: () => unwrap(api.history.$get({ query: { range } })),
        // Hourly or daily buckets; reading the last day of results is the heaviest query.
        refetchInterval: 5 * 60_000,
        staleTime: 60_000,
    })

export const recentIncidentsQuery = queryOptions({
    queryKey: ['incidents', 'recent'],
    queryFn: () => unwrap(api.incidents.$get({ query: { limit: '5' } })),
    refetchInterval: 60_000,
})

/** Every incident, or one area's, newest first, 50 at a time. */
export const incidentsQuery = (area: Area | undefined) =>
    infiniteQueryOptions({
        queryKey: ['incidents', 'all', area ?? null],
        queryFn: ({ pageParam }) =>
            unwrap(
                api.incidents.$get({
                    query: {
                        ...(pageParam && { before: String(pageParam) }),
                        ...(area && { area }),
                    },
                }),
            ),
        initialPageParam: null as number | null,
        getNextPageParam: page => page.next,
        refetchInterval: 60_000,
    })

export const incidentQuery = (id: string) =>
    queryOptions({
        queryKey: ['incident', id],
        queryFn: () => unwrap(api.incidents[':id'].$get({ param: { id } })),
        refetchInterval: query =>
            query.state.data?.status === 'resolved' ? false : 30_000,
        retry: false,
    })

export const costsQuery = queryOptions({
    queryKey: ['costs'],
    queryFn: () => unwrap(api.costs.$get()),
    // The data changes once an hour at most.
    refetchInterval: 5 * 60_000,
})
