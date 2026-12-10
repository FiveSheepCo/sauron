import {
    createRootRoute,
    createRoute,
    createRouter,
} from '@tanstack/react-router'
import type { Area } from '../shared/areas.ts'
import { Layout } from './App.tsx'
import { AreaPage } from './components/AreaPage.tsx'
import { IncidentList, IncidentPage } from './components/Incidents.tsx'
import { storedRange } from './components/RangeSwitch.tsx'
import { AllChecks } from './components/Services.tsx'
import { StatusPage } from './components/StatusPage.tsx'
import { hasCosts } from './overview.ts'
import {
    costsQuery,
    historyQuery,
    incidentQuery,
    incidentsQuery,
    overviewQuery,
    queryClient,
    recentIncidentsQuery,
} from './queries.ts'

/**
 * The app's pages. Routes are defined in code; data comes from TanStack Query inside the
 * pages, which keeps polling them. Deep links work because the static assets fall back to
 * the app for every path that isn't a file.
 *
 * Each route's loader only warms the queries its page reads, in the background: hovering a
 * link preloads the route (`defaultPreload: 'intent'`), so the page usually opens with its
 * data already there, and navigation never waits for the API.
 */
const rootRoute = createRootRoute({
    component: Layout,
    notFoundComponent: () => <p className="notice">There's no such page.</p>,
})

const statusRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/',
    loader: () => {
        void queryClient.prefetchQuery(overviewQuery)
        void queryClient.prefetchQuery(historyQuery('24h'))
        void queryClient.prefetchQuery(recentIncidentsQuery)
    },
    component: StatusPage,
})

const allRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/all',
    loader: () => {
        void queryClient.prefetchQuery(overviewQuery)
        void queryClient.prefetchQuery(historyQuery(storedRange()))
        void queryClient.prefetchQuery(recentIncidentsQuery)
        const overview = queryClient.getQueryData(overviewQuery.queryKey)
        if (overview && hasCosts(overview))
            void queryClient.prefetchQuery(costsQuery)
    },
    component: AllChecks,
})

/**
 * One page per dashboard area, at `/<area ID>`. The areas come from the configuration through
 * the overview; static routes (`/all`, `/incidents`) take precedence, and the configuration
 * can't use their paths as area IDs.
 */
const areaRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/$area',
    loader: ({ params }) => {
        void queryClient.prefetchQuery(overviewQuery)
        void queryClient.prefetchQuery(historyQuery(storedRange()))
        // Which areas show costs is in the overview; without it yet, the page loads them.
        const overview = queryClient.getQueryData(overviewQuery.queryKey)
        if (overview && hasCosts(overview, params.area))
            void queryClient.prefetchQuery(costsQuery)
    },
    component: function Area() {
        const { area } = areaRoute.useParams()
        return <AreaPage area={area} />
    },
})

const incidentsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/incidents',
    validateSearch: (search: Record<string, unknown>): { area?: Area } =>
        typeof search.area === 'string' && search.area !== ''
            ? { area: search.area }
            : {},
    loaderDeps: ({ search }) => ({ area: search.area }),
    loader: ({ deps }) => {
        void queryClient.prefetchInfiniteQuery(incidentsQuery(deps.area))
    },
    component: function Incidents() {
        const { area } = incidentsRoute.useSearch()
        return <IncidentList area={area} />
    },
})

const incidentRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/incidents/$incidentId',
    loader: ({ params }) => {
        void queryClient.prefetchQuery(incidentQuery(params.incidentId))
    },
    component: function Incident() {
        const { incidentId } = incidentRoute.useParams()
        return <IncidentPage id={incidentId} />
    },
})

const routeTree = rootRoute.addChildren([
    statusRoute,
    allRoute,
    areaRoute,
    incidentsRoute,
    incidentRoute,
])

export const router = createRouter({
    routeTree,
    defaultPreload: 'intent',
    scrollRestoration: true,
    // Page changes cross-fade through the View Transitions API where the browser has it
    // (styles.css shapes the animation, and turns it off for reduced motion).
    defaultViewTransition: true,
})

declare module '@tanstack/react-router' {
    interface Register {
        router: typeof router
    }
}
