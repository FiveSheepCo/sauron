import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'

const MIGRATIONS_DIR = join(import.meta.dirname, '..', '..', 'migrations')

class TestStatement {
    constructor(
        private readonly db: DatabaseSync,
        private readonly sql: string,
        private readonly params: SQLInputValue[] = [],
    ) {}

    bind(...params: unknown[]) {
        return new TestStatement(this.db, this.sql, params as SQLInputValue[])
    }

    all<T>() {
        const results = this.db.prepare(this.sql).all(...this.params) as T[]
        return Promise.resolve({ results, success: true, meta: {} })
    }

    first<T>() {
        const row = this.db.prepare(this.sql).get(...this.params) as
            | T
            | undefined
        return Promise.resolve(row ?? null)
    }

    run() {
        const changes = this.runSync()
        return Promise.resolve({ success: true, meta: { changes } })
    }

    /** Runs the statement and returns how many rows it changed, like D1's `meta.changes`. */
    runSync() {
        return Number(this.db.prepare(this.sql).run(...this.params).changes)
    }
}

export type TestD1 = D1Database & {
    /** Direct access for assertions. */
    query<T>(sql: string, ...params: SQLInputValue[]): T[]
}

/**
 * A D1-compatible database for tests: an in-memory SQLite database (node:sqlite) with every
 * migration in migrations/ applied, supporting the parts of the D1 API Sauron uses.
 */
export function createTestD1(): TestD1 {
    const db = new DatabaseSync(':memory:')
    for (const file of readdirSync(MIGRATIONS_DIR)
        .filter(name => name.endsWith('.sql'))
        .sort()) {
        db.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'))
    }

    const d1 = {
        prepare: (sql: string) => new TestStatement(db, sql),
        batch: (statements: TestStatement[]) => {
            // D1 runs a batch as one transaction.
            db.exec('BEGIN')
            try {
                for (const statement of statements) statement.runSync()
                db.exec('COMMIT')
            } catch (error) {
                db.exec('ROLLBACK')
                return Promise.reject(error)
            }
            return Promise.resolve(
                statements.map(() => ({ success: true, meta: {} })),
            )
        },
        query: <T>(sql: string, ...params: SQLInputValue[]) =>
            db.prepare(sql).all(...params) as T[],
    }
    return d1 as unknown as TestD1
}
