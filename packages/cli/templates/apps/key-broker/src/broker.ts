import * as age from 'age-encryption'
import { createRemoteJWKSet, type JWTPayload, type JWTVerifyGetKey, jwtVerify } from 'jose'

/**
 * The Key Broker's request handler, deployment-agnostic: `createBroker()`
 * returns a plain fetch handler over a pluggable store. The worker entrypoint
 * wraps it in a Durable Object; tests run it directly over the in-memory store.
 *
 * What it holds: age identities, by name. Each is generated here and no route
 * returns one. What it does with them: a sops file keeps its data key once per
 * recipient, encrypted to that recipient, and `POST /unwrap` takes those
 * encrypted copies and answers with the data key, for a caller it can name.
 * So the private half of a recipient is on no laptop and in no CI secret, and
 * every read of a secrets file is one line in a log.
 *
 * It may also hold one Cloudflare root token, and makes the calls that mint a
 * token with it for a caller it can name (`/cloudflare/...`). The root is
 * returned by no route, so it is at rest here and nowhere else.
 *
 * What it does not do: it cannot tell which file a data key belongs to, and a
 * caller who has unwrapped a file's key holds that key until the file is
 * re-encrypted. Taking a person out of the sign-in policy stops the next
 * unwrap, not the use of what they already read.
 *
 * Two kinds of caller are admitted, and each proves itself with a signed
 * token this handler verifies itself, whatever stands in front of it:
 *
 *  - a PERSON, by the assertion Cloudflare Access issues after a sign-in
 *    (`cf-access-jwt-assertion`, or `cf-access-token` where no Access edge
 *    rewrote the request). A person may use every key and may create one.
 *  - a GITHUB ACTIONS RUN, by the OIDC token GitHub mints for that run
 *    (`authorization: Bearer`). A run may use the keys of the first rule its
 *    claims match, and can create none. Tokens are minted for it only if
 *    that rule says so.
 */

const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com'
/** On a response: the store must restart for the restore it arranged to happen. */
export const RESTART_HEADER = 'x-key-broker-restart'
const KEY_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/
/** A sops file lists one wrapped copy per recipient; nothing real has this many. */
const MAX_WRAPPED = 64
const MAX_WRAPPED_BYTES = 8192
const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4'

export interface LogEntry {
  at: string
  who: string
  action: 'unwrap' | 'create-key' | 'refused' | 'restore' | 'root-token'
  key?: string
  detail?: string
  /** On a creation: the storage as it stood once the key was in it, to restore to. */
  bookmark?: string
}

/** Where to take the storage back to: a bookmark, exactly, or a time, roughly. */
export type RestoreTarget = { bookmark: string } | { at: number }

export interface BrokerStore {
  identity(name: string): Promise<string | undefined>
  /** Keeps `identity` under `name` unless one is already there; returns the one kept. */
  keepIdentity(name: string, identity: string): Promise<string>
  keyNames(): Promise<string[]>
  appendLog(entry: LogEntry): Promise<void>
  /** Newest first. */
  readLog(limit: number): Promise<LogEntry[]>
  /** The storage as it stands now, as a point that can be restored to. */
  bookmark?(): Promise<string>
  /**
   * Arranges for the storage to be as it was at the target once the store
   * restarts. Answers the bookmark chosen and one for the storage as it stands,
   * which undoes the restore.
   */
  restoreTo?(target: RestoreTarget): Promise<{ bookmark: string; undo: string }>
}

export function memoryStore(): BrokerStore {
  let identities = new Map<string, string>()
  let log: LogEntry[] = []
  const snapshots = new Map<string, { identities: Map<string, string>; log: LogEntry[] }>()
  const snapshot = (): string => {
    const bookmark = `memory-${snapshots.size + 1}`
    snapshots.set(bookmark, { identities: new Map(identities), log: [...log] })
    return bookmark
  }
  return {
    async bookmark() {
      return snapshot()
    },
    // Memory has no restart to wait for: the restore is done when this answers.
    async restoreTo(target) {
      const then = 'bookmark' in target ? snapshots.get(target.bookmark) : undefined
      if (!then || !('bookmark' in target)) throw new Error('no such point in this storage')
      const undo = snapshot()
      identities = new Map(then.identities)
      log = [...then.log]
      return { bookmark: target.bookmark, undo }
    },
    async identity(name) {
      return identities.get(name)
    },
    async keepIdentity(name, identity) {
      if (!identities.has(name)) identities.set(name, identity)
      return identities.get(name) as string
    },
    async keyNames() {
      return [...identities.keys()].toSorted()
    },
    async appendLog(entry) {
      log.push(entry)
    },
    async readLog(limit) {
      return log.slice(-limit).toReversed()
    },
  }
}

/** One rule: a run whose claims all match may use `keys`. `*` matches any run of characters. */
export interface GithubRule {
  claims: Record<string, string>
  keys: string[]
  /** The run may also have tokens minted with the root token this broker holds. */
  rootToken?: boolean
}

/** The Cloudflare token every other token of an account is minted from. */
export interface RootTokenConfig {
  accountId: string
  token: string
}

export interface BrokerConfig {
  access?: { teamDomain: string; aud: string }
  github?: { audience: string; allow: GithubRule[] }
  rootToken?: RootTokenConfig
}

/**
 * Reads the Worker's vars. A half-given pair is an error and not a silent
 * "off": a broker that quietly admits nobody looks the same from outside as
 * one that is misconfigured, and the second should say so.
 */
export function configFromEnv(env: Record<string, unknown>): BrokerConfig {
  const text = (name: string): string | undefined => {
    const value = env[name]
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
  }
  const config: BrokerConfig = {}

  const teamDomain = text('ACCESS_TEAM_DOMAIN')
  const aud = text('ACCESS_AUD')
  if (teamDomain || aud) {
    if (!teamDomain || !aud) {
      throw new Error('ACCESS_TEAM_DOMAIN and ACCESS_AUD are set together or not at all')
    }
    config.access = { teamDomain: teamDomain.replace(/^https?:\/\//, '').replace(/\/+$/, ''), aud }
  }

  const audience = text('GITHUB_AUDIENCE')
  const allow = text('GITHUB_ALLOW')
  if (audience || allow) {
    if (!audience || !allow) {
      throw new Error('GITHUB_AUDIENCE and GITHUB_ALLOW are set together or not at all')
    }
    config.github = { audience, allow: parseGithubRules(allow) }
  }

  const accountId = text('CLOUDFLARE_ACCOUNT_ID')
  const token = text('CLOUDFLARE_ROOT_TOKEN')
  if (token) {
    if (!accountId) throw new Error('CLOUDFLARE_ROOT_TOKEN needs CLOUDFLARE_ACCOUNT_ID beside it')
    config.rootToken = { accountId, token }
  }
  return config
}

export function parseGithubRules(text: string): GithubRule[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('GITHUB_ALLOW is not JSON')
  }
  if (!Array.isArray(parsed)) throw new Error('GITHUB_ALLOW is a JSON array of rules')
  return parsed.map((raw, index) => {
    const where = `GITHUB_ALLOW rule ${index + 1}`
    const rule = raw as Partial<GithubRule> | null
    const claims = rule?.claims
    const keys = rule?.keys
    if (!claims || typeof claims !== 'object' || Array.isArray(claims)) {
      throw new Error(`${where} needs "claims", an object of claim name to pattern`)
    }
    if (!Object.values(claims).every((v) => typeof v === 'string' && v !== '')) {
      throw new Error(`${where}: every claim pattern is a non-empty string`)
    }
    // GitHub signs a token for any repository on github.com with the same key.
    // A rule that does not pin whose repository it is admits all of them.
    const pinned = ['repository', 'repository_id', 'repository_owner', 'repository_owner_id']
    const pin = pinned.find((name) => name in claims)
    if (!pin || claims[pin]?.includes('*')) {
      throw new Error(
        `${where} must name a repository or an owner exactly (one of ${pinned.join(', ')}, with no "*")`,
      )
    }
    if (!Array.isArray(keys) || keys.length === 0 || !keys.every((k) => KEY_NAME.test(k))) {
      throw new Error(`${where} needs "keys", a list of key names`)
    }
    const rootToken = (rule as { rootToken?: unknown }).rootToken
    if (rootToken !== undefined && typeof rootToken !== 'boolean') {
      throw new Error(`${where}: "rootToken" is true or false`)
    }
    return {
      claims: claims as Record<string, string>,
      keys,
      ...(rootToken ? { rootToken: true } : {}),
    }
  })
}

function globMatches(pattern: string, value: string): boolean {
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*')
  return new RegExp(`^${source}$`).test(value)
}

export function matchGithubRule(rules: GithubRule[], claims: JWTPayload): GithubRule | undefined {
  return rules.find((rule) =>
    Object.entries(rule.claims).every(([name, pattern]) => {
      const value = claims[name]
      return typeof value === 'string' && globMatches(pattern, value)
    }),
  )
}

type Caller =
  | { kind: 'person'; who: string }
  | { kind: 'github'; who: string; keys: string[]; rootToken: boolean }

function mayUse(caller: Caller, key: string): boolean {
  return caller.kind === 'person' || caller.keys.includes(key)
}

class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  })
}

export interface BrokerOptions {
  store?: BrokerStore
  config: BrokerConfig
  /** Where each issuer's signing keys come from. Tests hand in local sets. */
  jwks?: { access?: JWTVerifyGetKey; github?: JWTVerifyGetKey }
  now?: () => Date
  /** How Cloudflare's API is reached. Tests hand in a stand-in. */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>
}

export function createBroker(options: BrokerOptions): { fetch(req: Request): Promise<Response> } {
  const store = options.store ?? memoryStore()
  const { config } = options
  const now = options.now ?? (() => new Date())

  const accessKeys =
    options.jwks?.access ??
    (config.access
      ? createRemoteJWKSet(new URL(`https://${config.access.teamDomain}/cdn-cgi/access/certs`))
      : undefined)
  const githubKeys =
    options.jwks?.github ??
    (config.github ? createRemoteJWKSet(new URL(`${GITHUB_ISSUER}/.well-known/jwks`)) : undefined)

  async function identify(req: Request): Promise<Caller> {
    const bearer = req.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1]
    if (bearer) {
      if (!config.github || !githubKeys) {
        throw new Refused(401, 'this broker admits no GitHub Actions run')
      }
      let claims: JWTPayload
      try {
        ;({ payload: claims } = await jwtVerify(bearer, githubKeys, {
          issuer: GITHUB_ISSUER,
          audience: config.github.audience,
          currentDate: now(),
        }))
      } catch (err) {
        throw new Refused(401, `GitHub token refused: ${(err as Error).message}`)
      }
      const who = `github:${String(claims.repository)}@${String(claims.ref)} run ${String(claims.run_id)}`
      const rule = matchGithubRule(config.github.allow, claims)
      if (!rule) throw new Refused(403, `no rule admits ${who}`)
      return { kind: 'github', who, keys: rule.keys, rootToken: rule.rootToken === true }
    }

    const assertion =
      req.headers.get('cf-access-jwt-assertion') ?? req.headers.get('cf-access-token')
    if (assertion) {
      if (!config.access || !accessKeys) throw new Refused(401, 'this broker admits no sign-in')
      let claims: JWTPayload
      try {
        ;({ payload: claims } = await jwtVerify(assertion, accessKeys, {
          issuer: `https://${config.access.teamDomain}`,
          audience: config.access.aud,
          currentDate: now(),
        }))
      } catch (err) {
        throw new Refused(401, `sign-in refused: ${(err as Error).message}`)
      }
      // A service token's assertion carries a common name and no address. It
      // is a stored secret standing in for a person, which is what this broker
      // exists to remove, so it is not admitted as one.
      if (typeof claims.email !== 'string' || claims.email === '') {
        throw new Refused(403, 'the sign-in names no person')
      }
      return { kind: 'person', who: claims.email }
    }

    throw new Refused(401, 'no credential: sign in, or send a GitHub Actions token')
  }

  async function open(enc: string, identity: string): Promise<Uint8Array | undefined> {
    try {
      const decrypter = new age.Decrypter()
      decrypter.addIdentity(identity)
      return await decrypter.decrypt(age.armor.decode(enc), 'uint8array')
    } catch {
      return undefined
    }
  }

  async function refuse(caller: Caller, status: number, why: string, key?: string): Promise<never> {
    await store.appendLog({
      at: now().toISOString(),
      who: caller.who,
      action: 'refused',
      key,
      detail: why,
    })
    throw new Refused(status, why)
  }

  /**
   * A sops file names each recipient beside the copy of the data key encrypted
   * to it, so the key that opens a file is looked up by its public half and
   * nothing is tried. What the caller sends only selects: the key selected is
   * the key the caller's rule is checked against, and a copy sent under a
   * recipient it was not encrypted to opens with nothing.
   */
  async function unwrap(req: Request, caller: Caller): Promise<Response> {
    const body = (await req.json().catch(() => null)) as { wrapped?: unknown } | null
    const wrapped = body?.wrapped
    const copy = (w: unknown): w is { recipient: string; enc: string } =>
      typeof w === 'object' &&
      w !== null &&
      typeof (w as { recipient?: unknown }).recipient === 'string' &&
      typeof (w as { enc?: unknown }).enc === 'string' &&
      (w as { enc: string }).enc.length <= MAX_WRAPPED_BYTES
    if (
      !Array.isArray(wrapped) ||
      wrapped.length === 0 ||
      wrapped.length > MAX_WRAPPED ||
      !wrapped.every(copy)
    ) {
      throw new Refused(
        400,
        'body is { "wrapped": [{ "recipient", "enc" }] }: the entries under sops.age in the file',
      )
    }

    const held = new Map<string, string>()
    for (const name of await store.keyNames()) {
      const recipient = await recipientOf(name)
      if (recipient) held.set(recipient, name)
    }
    const ours = (wrapped as Array<{ recipient: string; enc: string }>)
      .map((w) => ({ name: held.get(w.recipient), enc: w.enc }))
      .filter((w): w is { name: string; enc: string } => w.name !== undefined)
    if (ours.length === 0) {
      return refuse(
        caller,
        404,
        'no key held here is a recipient of this file: is the broker in its .sops.yaml rule?',
      )
    }

    // A file encrypted to two of ours is opened by the one this caller holds.
    const mine = ours.find((w) => mayUse(caller, w.name))
    if (!mine) {
      const closed = ours.map((w) => `"${w.name}"`).join(', ')
      return refuse(
        caller,
        403,
        `this file opens with the key ${closed}, which ${caller.who} may not use`,
        ours[0]?.name,
      )
    }

    const identity = await store.identity(mine.name)
    const dataKey = identity ? await open(mine.enc, identity) : undefined
    // A sops data key is 32 bytes. Anything else encrypted to one of our
    // recipients is not a secrets file, and this is not a way to read it.
    if (!dataKey || dataKey.length !== 32) {
      return refuse(
        caller,
        422,
        `the copy sent for the key "${mine.name}" is not a sops data key encrypted to it`,
        mine.name,
      )
    }
    await store.appendLog({
      at: now().toISOString(),
      who: caller.who,
      action: 'unwrap',
      key: mine.name,
    })
    // How many of the file's recipients are not keys held here. Zero means
    // this broker's storage is the only thing that can open the file, and the
    // caller is told, because losing that storage would then lose the file.
    const outside = wrapped.length - ours.length
    return json({ key: mine.name, dataKey: btoa(String.fromCharCode(...dataKey)), outside })
  }

  async function recipientOf(name: string): Promise<string | undefined> {
    const identity = await store.identity(name)
    return identity ? age.identityToRecipient(identity) : undefined
  }

  let rootId: string | undefined
  async function ownId(root: RootTokenConfig): Promise<string> {
    const res = await (options.fetch ?? fetch)(
      `${CLOUDFLARE_API}/accounts/${root.accountId}/tokens/verify`,
      { headers: { authorization: `Bearer ${root.token}` } },
    )
    const answer = (await res.json().catch(() => null)) as { result?: { id?: unknown } } | null
    const id = answer?.result?.id
    if (!res.ok || typeof id !== 'string' || id === '') {
      throw new Refused(
        502,
        `Cloudflare did not say which token the root is (HTTP ${res.status}), so no token is changed`,
      )
    }
    return id
  }

  /**
   * The root token mints every other token of the account, so a copy of it in
   * each project is the account at rest in each project, and Cloudflare lets no
   * token mint another that can mint: there is no lesser root to hand out. So
   * the root stays here and the caller's request is made with it: the token
   * routes of the one account, and the zone lookup a policy on a zone needs.
   * What is asked for is not judged. A caller admitted here may mint any token,
   * as it could holding the root; what it cannot do is keep the root.
   */
  async function withRoot(req: Request, caller: Caller, path: string): Promise<Response> {
    const root = config.rootToken
    if (!root) throw new Refused(501, 'this broker holds no root token')
    if (caller.kind === 'github' && !caller.rootToken) {
      return refuse(caller, 403, `no rule mints tokens for ${caller.who}`)
    }
    const pathname = path.split('?')[0] ?? ''
    const tokens = `/accounts/${root.accountId}/tokens`
    // What follows the token collection: an id or a fixed word, then at most
    // more of the same. Anything else (an encoded slash, a dot) is not one of
    // Cloudflare's token paths, and is not sent on for Cloudflare to decide.
    const below =
      pathname === tokens
        ? []
        : pathname.startsWith(`${tokens}/`)
          ? pathname.slice(tokens.length + 1).split('/')
          : undefined
    const reads = req.method === 'GET' || req.method === 'HEAD'
    const ours =
      below?.every((segment) => /^[A-Za-z0-9_-]+$/.test(segment)) ??
      (req.method === 'GET' && pathname === '/zones')
    if (!ours) {
      return refuse(
        caller,
        403,
        `${req.method} ${pathname} is not a call made with the root token: ` +
          `only the tokens of the account held here, and a zone lookup`,
      )
    }
    // The root is one of the account's tokens. Rolled through here, its new
    // value would be the answer: the one thing no route returns. Changed or
    // deleted, every project loses its minting at once. So nothing is written
    // to it here, and if which token it is cannot be learned, nothing is
    // written to any.
    const target = below?.[0]
    if (!reads && target !== undefined) {
      rootId ??= await ownId(root)
      if (target.toLowerCase() === rootId.toLowerCase()) {
        return refuse(
          caller,
          403,
          `${req.method} ${pathname} would change the root token itself, which is not done through the broker`,
        )
      }
    }
    const res = await (options.fetch ?? fetch)(`${CLOUDFLARE_API}${path}`, {
      method: req.method,
      headers: { authorization: `Bearer ${root.token}`, 'content-type': 'application/json' },
      body: reads ? undefined : await req.text(),
    })
    // A token made, changed, rolled or deleted is a line. The paths name a
    // token by its id and no body is kept: one of them carries a token's value.
    if (!reads) {
      await store.appendLog({
        at: now().toISOString(),
        who: caller.who,
        action: 'root-token',
        detail: `${req.method} ${pathname}: ${res.status}`,
      })
    }
    return new Response(await res.text(), {
      status: res.status,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    })
  }

  return {
    async fetch(req) {
      const url = new URL(req.url)
      // `/ci/...` is the same routes under a prefix, so an Access application
      // can bypass that path for runs that cannot sign in. The prefix decides
      // nothing here: every route checks its caller's token either way.
      const route = url.pathname.replace(/^\/ci(?=\/)/, '')

      if (route === '/' && req.method === 'GET') {
        return new Response('zbc key broker\n', { headers: { 'content-type': 'text/plain' } })
      }

      try {
        const caller = await identify(req)

        if (route === '/unwrap' && req.method === 'POST') return await unwrap(req, caller)

        if (route === '/keys' && req.method === 'GET') {
          const keys = []
          for (const name of await store.keyNames()) {
            if (mayUse(caller, name)) keys.push({ name, recipient: await recipientOf(name) })
          }
          return json({ keys })
        }

        if (route === '/keys' && req.method === 'POST') {
          if (caller.kind !== 'person') throw new Refused(403, 'a key is created by a person')
          const body = (await req.json().catch(() => null)) as { name?: unknown } | null
          const name = body?.name
          if (typeof name !== 'string' || !KEY_NAME.test(name)) {
            throw new Refused(400, 'a key name is lowercase letters, digits and dashes, 32 at most')
          }
          // A name is taken once. On a broker several projects share, a second
          // `production` handed the first one's recipient would encrypt one
          // project's secrets to another's key, with nothing failing anywhere.
          if (await store.identity(name)) {
            throw new Refused(
              409,
              `a key named "${name}" already exists. GET /keys lists it with its recipient; a new key needs another name`,
            )
          }
          const fresh = await age.generateIdentity()
          const kept = await store.keepIdentity(name, fresh)
          // Two creations of one name at once: one identity is kept, and the
          // caller whose identity it is not is told the name was taken.
          if (kept !== fresh) throw new Refused(409, `a key named "${name}" already exists`)
          await store.appendLog({
            at: now().toISOString(),
            who: caller.who,
            action: 'create-key',
            key: name,
            bookmark: await store.bookmark?.(),
          })
          return json({ name, recipient: await age.identityToRecipient(kept) }, 201)
        }

        if (route.startsWith('/cloudflare/')) {
          return await withRoot(req, caller, route.slice('/cloudflare'.length) + url.search)
        }

        if (route === '/log' && req.method === 'GET') {
          if (caller.kind !== 'person') throw new Refused(403, 'the log is read by a person')
          const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 50, 1), 500)
          return json({ entries: await store.readLog(limit) })
        }

        if (route === '/bookmark' && req.method === 'GET') {
          if (caller.kind !== 'person') throw new Refused(403, 'a bookmark is read by a person')
          if (!store.bookmark) throw new Refused(501, 'this storage keeps no history to restore')
          return json({ bookmark: await store.bookmark() })
        }

        // The keys have no copy anywhere, but the storage keeps its own
        // history. A restore takes all of it back: every key made since the
        // target is gone again, and so is every log line. What the caller is
        // handed is the way to undo it.
        if (route === '/restore' && req.method === 'POST') {
          if (caller.kind !== 'person') throw new Refused(403, 'a restore is done by a person')
          if (!store.restoreTo) throw new Refused(501, 'this storage keeps no history to restore')
          const body = (await req.json().catch(() => null)) as {
            bookmark?: unknown
            at?: unknown
          } | null
          const at = typeof body?.at === 'string' ? Date.parse(body.at) : Number.NaN
          const target: RestoreTarget | undefined =
            typeof body?.bookmark === 'string' && body.bookmark !== '' && body.at === undefined
              ? { bookmark: body.bookmark }
              : body?.bookmark === undefined && Number.isFinite(at) && at < now().getTime()
                ? { at }
                : undefined
          if (!target) {
            throw new Refused(400, 'body is { "bookmark" } or { "at": <a past time, ISO 8601> }')
          }
          let done: { bookmark: string; undo: string }
          try {
            done = await store.restoreTo(target)
          } catch (err) {
            throw new Refused(400, `cannot restore to that: ${(err as Error).message}`)
          }
          // The line recording this is written by whoever restarts the store,
          // after the restart: written now, the restore would take it back.
          const entry: LogEntry = {
            at: now().toISOString(),
            who: caller.who,
            action: 'restore',
            detail: `to ${done.bookmark}; undo with ${done.undo}`,
          }
          return json({ restored: done.bookmark, undo: done.undo, entry }, 200, {
            [RESTART_HEADER]: '1',
          })
        }

        return json({ error: 'not found' }, 404)
      } catch (err) {
        if (err instanceof Refused) return json({ error: err.message }, err.status)
        throw err
      }
    },
  }
}
