import {
  type BrokerStore,
  configFromEnv,
  createBroker,
  type LogEntry,
  RESTART_HEADER,
} from './broker'

/**
 * Cloudflare Worker entrypoint. Every request goes to one Durable Object,
 * whose storage is the only place the age identities exist: they are generated
 * inside it and no route returns one.
 *
 * That is the whole of what keeps them. Anyone who can deploy a Worker of this
 * name to this account can replace this code with code that does return them,
 * so the account, and every token on it that can write Workers scripts, is the
 * boundary. Sign-in decides who may ask this Worker; it does not decide who
 * may replace it.
 */

interface Env {
  KEYS: DurableObjectNamespace
  ACCESS_TEAM_DOMAIN?: string
  ACCESS_AUD?: string
  GITHUB_AUDIENCE?: string
  GITHUB_ALLOW?: string
  CLOUDFLARE_ACCOUNT_ID?: string
  /** A secret, not a var: `wrangler secret put CLOUDFLARE_ROOT_TOKEN`. */
  CLOUDFLARE_ROOT_TOKEN?: string
}

export class KeyBrokerKeys {
  private broker: ReturnType<typeof createBroker> | undefined
  private misconfigured: string | undefined

  private store: BrokerStore

  constructor(
    private ctx: DurableObjectState,
    env: Env,
  ) {
    const storage = ctx.storage
    const store: BrokerStore = {
      // The storage is SQLite-backed, which keeps thirty days of its own
      // history. A time is resolved to the nearest point the history marks,
      // which on a quiet object can be well before the time asked for; a
      // bookmark is exact.
      bookmark() {
        return storage.getCurrentBookmark()
      },
      async restoreTo(target) {
        const bookmark =
          'bookmark' in target ? target.bookmark : await storage.getBookmarkForTime(target.at)
        const undo = await storage.onNextSessionRestoreBookmark(bookmark)
        return { bookmark, undo }
      },
      async identity(name) {
        return (await storage.get<string>(`key:${name}`)) ?? undefined
      },
      keepIdentity(name, identity) {
        return storage.transaction(async (txn) => {
          const existing = await txn.get<string>(`key:${name}`)
          if (existing) return existing
          await txn.put(`key:${name}`, identity)
          return identity
        })
      },
      async keyNames() {
        const found = await storage.list<string>({ prefix: 'key:' })
        return [...found.keys()].map((k) => k.slice('key:'.length)).toSorted()
      },
      async appendLog(entry) {
        await storage.put(`log:${entry.at}:${crypto.randomUUID()}`, entry)
      },
      async readLog(limit) {
        const found = await storage.list<LogEntry>({ prefix: 'log:', reverse: true, limit })
        return [...found.values()]
      },
    }
    this.store = store
    try {
      this.broker = createBroker({
        store,
        config: configFromEnv(env as unknown as Record<string, unknown>),
      })
    } catch (err) {
      this.misconfigured = (err as Error).message
    }
  }

  async fetch(req: Request): Promise<Response> {
    // Two paths only the Worker below can ask for: it refuses them from outside.
    const path = new URL(req.url).pathname
    if (path === INTERNAL_RESTART) {
      // Ends this instance. The next request starts one on the restored storage.
      this.ctx.abort('restoring storage')
      return new Response(null, { status: 204 })
    }
    if (path === INTERNAL_LOG) {
      await this.store.appendLog((await req.json()) as LogEntry)
      return new Response(null, { status: 204 })
    }
    if (!this.broker) {
      return new Response(
        JSON.stringify({ error: `key broker misconfigured: ${this.misconfigured}` }),
        {
          status: 500,
          headers: { 'content-type': 'application/json' },
        },
      )
    }
    return this.broker.fetch(req)
  }
}

const INTERNAL_RESTART = '/__restart'
const INTERNAL_LOG = '/__log'

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const keys = () => env.KEYS.get(env.KEYS.idFromName('broker'))
    if (/^\/(ci\/)?__/.test(new URL(req.url).pathname)) {
      return new Response(JSON.stringify({ error: 'not found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })
    }
    const res = await keys().fetch(req)
    if (!res.headers.has(RESTART_HEADER)) return res

    // A restore was arranged and takes effect when the object restarts. Ending
    // it fails the call that asks, which is the restart happening. The line
    // that records the restore is written after it, into the restored storage,
    // or the restore would take the line back with everything else.
    const body = (await res.json()) as { entry?: LogEntry; warnings?: string[] }
    const warnings: string[] = []
    // From here the restore is arranged and the caller must be answered
    // whatever fails: the bookmark that undoes it is in this body and nowhere
    // else until the log line below is written.
    const ended = await keys()
      .fetch(new Request(`https://broker${INTERNAL_RESTART}`))
      .then(
        () => false, // it answered, so it is still the same instance
        () => true,
      )
    if (!ended) {
      warnings.push(
        'the object did not restart, so the restore has not happened yet: it will when Cloudflare next restarts it. Anything written until then is lost with it.',
      )
    }
    if (body.entry) {
      const logged = await keys()
        .fetch(
          new Request(`https://broker${INTERNAL_LOG}`, {
            method: 'POST',
            body: JSON.stringify(body.entry),
          }),
        )
        .then(
          (r) => r.ok,
          () => false,
        )
      if (!logged) {
        warnings.push(
          'the restore could not be written to the log. Keep the undo bookmark from this answer: it is recorded nowhere else.',
        )
      }
    }
    if (warnings.length > 0) body.warnings = warnings
    return new Response(JSON.stringify(body), {
      status: res.status,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    })
  },
}
