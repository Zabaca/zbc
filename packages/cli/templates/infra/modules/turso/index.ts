import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { z } from 'zod'
import { defineModule } from '../../src/define-module'
import { requireMerged } from '../../src/merged'

/**
 * Retry `probe` until it stops throwing.
 *
 * WHY, stated carefully, because THREE confident explanations for this have
 * already been wrong (two mine, one a reviewer's). On 2026-08-01 a preview
 * deploy 404'd connecting to a database created 326ms earlier. The root cause
 * was never established. What IS established, each checked rather than
 * reasoned:
 *
 *   - Only the fastest run failed. Four creates, by create-to-connect gap:
 *     326ms 404, 662ms OK, 1263ms OK, 1414ms OK.
 *   - The `<db>-<org>.turso.io` URL the old code built was NOT the cause. It
 *     still answers 200, and two earlier previews created databases and
 *     migrated through it fine.
 *   - A create-then-connect race did NOT reproduce from a workstation: three
 *     fresh databases answered at ~140ms. That rules it out from here, not
 *     from CI, which runs on a different network.
 *
 * So: a bounded retry for a transient failure whose mechanism is unknown, not
 * a fix for a diagnosed bug. If it fires, capture the timing and the response
 * body, because that is the evidence nobody has yet. Do not write a cause into
 * this comment without evidence that survives someone trying to break it.
 *
 * Probes reachability rather than retrying migrate() itself, so a genuine
 * migration error still fails on the first try instead of being attempted
 * `attempts` times and reported as a timeout.
 */
export async function waitUntilReachable(
  probe: () => Promise<unknown>,
  {
    attempts = 10,
    delayMs = 2000,
    sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)),
  } = {},
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await probe()
      return
    } catch (err) {
      if (attempt >= attempts) {
        throw new Error(`still unreachable after ${attempt} attempts: ${err}`, { cause: err })
      }
      if (attempt === 1) console.log('  Waiting for the database endpoint to come up...')
      await sleep(delayMs)
    }
  }
}

/**
 * `@libsql/client` and `drizzle-orm` are turso's OPTIONAL dependencies, and this
 * is the seam that keeps them optional.
 *
 * Only the `migrationsDir` branch of `apply` touches them, so `registry.json`
 * lists them under `optionalDependencies` and `zbc add turso` does not pull
 * drizzle into a repository that has no migrations to run. A plain
 * `await import('@libsql/client')` contradicts that: it is a module TypeScript
 * must resolve at compile time, so every consumer that took the module at its
 * word and skipped them compiles three unresolvable imports; `modules/` is the
 * tree they vendor, so the errors are theirs, not just ours.
 *
 * Going through a specifier the compiler cannot fold to a literal moves that
 * resolution to runtime, where the branch has already established the package is
 * installed. The types below are the price: the surface used is written out here
 * rather than read off the real package, so it has to be kept honest by hand.
 * Both are small and neither is on a version we pin.
 */
const importOptional = <T>(specifier: string): Promise<T> => import(specifier) as Promise<T>

/** The one function this module calls in `@libsql/client`, and the two it calls on the result. */
interface LibsqlClientModule {
  createClient(config: { url: string; authToken?: string }): LibsqlClient
}

interface LibsqlClient {
  execute(sql: string): Promise<{ rows: Array<Record<string, unknown>> }>
  close(): void
}

/** The handle is opaque here: it is created and then handed straight to `migrate`. */
interface DrizzleLibsqlModule {
  drizzle(client: LibsqlClient): unknown
}

interface DrizzleMigratorModule {
  migrate(db: unknown, config: { migrationsFolder: string }): Promise<void>
}

/** What `meta/_journal.json` says of one migration; drizzle runs these and nothing else. */
interface JournalEntry {
  tag: string
  when: number
  breakpoints?: boolean
}

const JOURNAL = 'meta/_journal.json'

function journalEntries(text: string): JournalEntry[] {
  return (JSON.parse(text) as { entries: JournalEntry[] }).entries
}

/**
 * The journal entries with no row in drizzle's ledger, and the ledger's rows
 * with no entry. An entry's `when` is what drizzle records as `created_at`.
 */
function compareLedger(entries: JournalEntry[], rows: Array<Record<string, unknown>>) {
  const unmatched = rows.map((row) => Number(row.created_at))
  const pending = entries.filter((entry) => {
    const at = unmatched.indexOf(entry.when)
    if (at >= 0) unmatched.splice(at, 1)
    return at < 0
  })
  return { pending, orphans: unmatched }
}

/**
 * Read `__drizzle_migrations` back and throw unless every journal entry has a
 * row. drizzle runs only entries dated later than the last one it recorded, so
 * one dated earlier is skipped and `migrate()` still succeeds.
 */
async function proveApplied(
  client: LibsqlClient,
  folder: string,
  opts: { label: string; dir: string },
): Promise<void> {
  const entries = journalEntries(fs.readFileSync(path.join(folder, JOURNAL), 'utf8'))
  let rows: Array<Record<string, unknown>>
  try {
    rows = (await client.execute('SELECT created_at FROM __drizzle_migrations')).rows
  } catch (err) {
    throw new Error(
      `${opts.label}: drizzle reported success, and the ledger (__drizzle_migrations) could not be ` +
        `read back, so nothing shows the migrations ran: ${(err as Error).message}`,
      { cause: err },
    )
  }
  const { pending, orphans } = compareLedger(entries, rows)

  if (orphans.length > 0) {
    console.warn(
      `  ⚠ ${opts.label}: the ledger lists ${orphans.length} migration(s) with no entry in ` +
        `${opts.dir}/${JOURNAL} (created_at ${orphans.join(', ')}). This checkout is behind, or they ` +
        'ran from another branch, or their entries were removed or re-dated.',
    )
  }

  if (pending.length > 0) {
    const newest = Math.max(...rows.map((row) => Number(row.created_at)), 0)
    const records = pending.map((entry) => {
      const sql = fs.readFileSync(path.join(folder, `${entry.tag}.sql`), 'utf8')
      const hash = createHash('sha256').update(sql).digest('hex')
      return `INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('${hash}', ${entry.when});`
    })
    throw new Error(
      `${opts.label}: ${pending.length} migration(s) in ${opts.dir} did not run: ` +
        `${pending.map((e) => `${e.tag} (when ${e.when})`).join(', ')}. drizzle runs only entries ` +
        `dated later than the last one it recorded (${newest}). Give each a later "when" in ` +
        `${JOURNAL} and apply again. If its SQL already ran by hand, record it instead:\n  ` +
        records.join('\n  '),
    )
  }
  console.log(`  Ledger read back: none of ${entries.length} migration(s) is pending`)
}

export const tursoModule = defineModule({
  name: 'turso',
  configSchema: z.object({
    orgName: z.string(),
    dbName: z.string(),
    group: z.string().default('default'),
    primaryLocation: z.string().default('iad'),
    /**
     * Path to a Drizzle migrations folder, relative to the monorepo root
     * (resolved via ctx.projectRoot). When provided, apply() runs migrations
     * after database creation. Idempotent.
     */
    migrationsDir: z.string().optional(),
    /**
     * Run `migrationsDir` only when every migration the journal names (its
     * `.sql` file and its journal entry) is on the main branch of the remote;
     * otherwise the apply stops before anything is touched. `true` takes the
     * branch the remote's HEAD names, `{ branch }` another. Set it on
     * production and leave it off a preview. `ZBC_ALLOW_UNMERGED` lets named
     * files through for one run; see `../../src/merged`.
     */
    requireMerged: z.union([z.boolean(), z.object({ branch: z.string().min(1) })]).optional(),
  }),
  outputs: z.object({
    databaseUrl: z.string(),
    authToken: z.string(),
  }),
  async apply(config, ctx) {
    const apiToken = ctx.secret('TURSO_API_TOKEN')
    const label = `turso "${config.dbName}"`

    // Both checked before anything is called: a database must not be left
    // behind a folder that cannot run.
    if (config.requireMerged && !config.migrationsDir) {
      throw new Error(
        'requireMerged guards the files of migrationsDir, and this instance declares no migrationsDir: set it, or remove the key.',
      )
    }
    if (config.requireMerged && config.migrationsDir) {
      const journal = path.resolve(ctx.projectRoot, config.migrationsDir, JOURNAL)
      if (!fs.existsSync(journal)) {
        throw new Error(`migrationsDir "${config.migrationsDir}" has no ${JOURNAL} (${journal})`)
      }
      const entries = journalEntries(fs.readFileSync(journal, 'utf8'))
      requireMerged({
        label,
        database: config.dbName,
        projectRoot: ctx.projectRoot,
        dir: config.migrationsDir,
        files: entries.map((e) => `${e.tag}.sql`),
        branch: typeof config.requireMerged === 'object' ? config.requireMerged.branch : undefined,
        // The entry decides whether and how the file runs, so it is merged too.
        alsoDiffers: (file, main) => {
          const entry = entries.find((e) => `${e.tag}.sql` === file)!
          const text = main.read(JOURNAL)
          const merged = (text === undefined ? [] : journalEntries(text)).some(
            (e) =>
              e.tag === entry.tag && e.when === entry.when && e.breakpoints === entry.breakpoints,
          )
          return merged ? undefined : `its entry in ${JOURNAL} is not on that branch`
        },
      })
    }

    // Imported here rather than at the top of the file, the way the migration
    // dependencies below already are: a consumer that vendors zbc-core but
    // declares no turso instance never installs `@tursodatabase/api`, and an
    // eager import makes merely *loading* this module throw for them, which
    // took `reachable.test.ts` down with it, a test that touches no client at
    // all. Nothing needs the API client until an apply actually runs.
    const { createClient } = await import('@tursodatabase/api')
    const turso = createClient({ org: config.orgName, token: apiToken })

    // Check if database already exists
    const databases = await turso.databases.list()
    const existing = databases.find((db) => db.name === config.dbName)
    let hostname = existing?.hostname

    if (existing) {
      console.log(`  Database "${config.dbName}" already exists`)

      if (existing.group && existing.group !== config.group) {
        console.warn(`  ⚠ Drift: group is "${existing.group}" but config says "${config.group}"`)
      }
      if (existing.primaryRegion && existing.primaryRegion !== config.primaryLocation) {
        console.warn(
          `  ⚠ Drift: location is "${existing.primaryRegion}" but config says "${config.primaryLocation}"`,
        )
      }
    } else {
      // Ensure group exists
      try {
        const groups = await turso.groups.list()
        const groupExists = groups.some((g) => g.name === config.group)
        if (!groupExists) {
          await turso.groups.create(config.group, config.primaryLocation)
          console.log(`  Created group "${config.group}" at ${config.primaryLocation}`)
        }
      } catch {
        // Group may already exist; continue
      }

      const created = await turso.databases.create(config.dbName, { group: config.group })
      // Use the hostname the API RETURNS rather than rebuilding it. The old
      // code guessed `<db>-<org>.turso.io`; the API hands back a
      // region-qualified name (`...-zabaca.aws-us-west-2.turso.io`).
      //
      // HYGIENE, NOT A FIX. Both forms currently answer 200, so the guess did
      // not cause the 2026-08-01 failure; an earlier version of this comment
      // said it did and was wrong. The reason to stop guessing is that the
      // format is not ours to depend on, not that it is broken today.
      hostname = created.hostname
      console.log(`  Created database "${config.dbName}" in group "${config.group}"`)
    }
    if (!hostname) throw new Error(`Turso returned no hostname for "${config.dbName}"`)

    // Generate an auth token
    const tokenResponse = await turso.databases.createToken(config.dbName, {
      authorization: 'full-access',
    })

    const databaseUrl = `libsql://${hostname}`

    if (config.migrationsDir) {
      const { createClient: createLibsqlClient } =
        await importOptional<LibsqlClientModule>('@libsql/client')
      const { drizzle } = await importOptional<DrizzleLibsqlModule>('drizzle-orm/libsql')
      const { migrate } = await importOptional<DrizzleMigratorModule>('drizzle-orm/libsql/migrator')

      const folder = path.resolve(ctx.projectRoot, config.migrationsDir)
      const migrationClient = createLibsqlClient({
        url: databaseUrl,
        authToken: tokenResponse.jwt,
      })
      const migrationDb = drizzle(migrationClient)

      await waitUntilReachable(() => migrationClient.execute('select 1'))

      console.log(`  Applying migrations from ${folder}`)
      await migrate(migrationDb, { migrationsFolder: folder })
      await proveApplied(migrationClient, folder, { label, dir: config.migrationsDir })
      console.log(`  ✓ Migrations applied`)

      migrationClient.close()
    }

    return {
      databaseUrl,
      authToken: tokenResponse.jwt,
    }
  },
  async destroy(config, ctx) {
    const apiToken = ctx.secret('TURSO_API_TOKEN')

    const { createClient } = await import('@tursodatabase/api')
    const turso = createClient({ org: config.orgName, token: apiToken })

    try {
      await turso.databases.delete(config.dbName)
      console.log(`  Deleted database "${config.dbName}"`)
    } catch (err) {
      // Gone is what the listing says, not what the delete's error says: the
      // client's errors differ by version, and a listing that fails too (a
      // rejected token, no network) proves nothing.
      const listed = await turso.databases.list().catch(() => undefined)
      if (listed && !listed.some((db) => db.name === config.dbName)) {
        console.log(`  Database "${config.dbName}" is already gone`)
        return
      }
      throw Object.assign(
        new Error(`Database "${config.dbName}" was not deleted: ${(err as Error).message}`),
        { [Symbol.for('zbc.destroy.leftStanding')]: true },
      )
    }
  },
})
