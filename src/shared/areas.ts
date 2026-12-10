/**
 * The dashboard's sections, defined in the instance's monitoring configuration (`areas` in
 * `sauron.config.ts`). Every check belongs to at least one: a service sets the area of its
 * checks, and a check can override it. Pages filter by area, so adding a service never
 * touches the dashboard's code, and neither does adding an area.
 */
export type AreaDefinition = {
    /** Stable ID, also the area page's path (`/<id>`). */
    id: string
    name: string
    description?: string
    /** What the status page counts: whole services (default), or single checks (websites). */
    counts?: 'services' | 'checks'
}

/** An area's ID. */
export type Area = string

/** Areas used when the configuration lists none. */
export const DEFAULT_AREAS: AreaDefinition[] = [
    { id: 'services', name: 'Services' },
]

/** Paths the dashboard and API already use, so no area page can take them. */
const RESERVED_AREA_IDS = new Set(['all', 'incidents', 'api', 'cdn-cgi'])

const AREA_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/

/** Problems with a list of areas, as messages; empty when it's fine. */
export function validateAreas(areas: AreaDefinition[]): string[] {
    const errors: string[] = []
    if (areas.length === 0) errors.push('areas: needs at least one area')
    const ids = new Set<string>()
    for (const area of areas) {
        const path = `areas.${area.id}`
        if (!AREA_ID_PATTERN.test(area.id)) errors.push(`${path}: invalid ID`)
        if (RESERVED_AREA_IDS.has(area.id))
            errors.push(`${path}: "${area.id}" is a reserved path`)
        if (ids.has(area.id)) errors.push(`${path}: duplicate area ID`)
        ids.add(area.id)
        if (area.name.trim() === '') errors.push(`${path}: needs a name`)
    }
    return errors
}
