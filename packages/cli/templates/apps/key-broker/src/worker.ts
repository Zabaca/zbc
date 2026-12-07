import { type BrokerStore, configFromEnv, createBroker, type LogEntry } from './broker'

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
}

export class KeyBrokerKeys {
  private broker: ReturnType<typeof createBroker> | undefined
  private misconfigured: string | undefined

  constructor(ctx: DurableObjectState, env: Env) {
    const storage = ctx.storage
    const store: BrokerStore = {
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

export default {
  fetch(req: Request, env: Env): Promise<Response> {
    return env.KEYS.get(env.KEYS.idFromName('broker')).fetch(req)
  },
}
