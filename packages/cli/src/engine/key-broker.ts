import { createDecipheriv, createHash } from 'node:crypto'
import * as path from 'node:path'
import type { KeyBrokerConfig } from '../utils/load-config'

/**
 * The CLI's side of the Key Broker (ADR-0024).
 *
 * A sops file is encrypted once, with a data key, and keeps that data key once
 * per recipient, encrypted to each. Opening the file has always meant holding
 * a recipient's private key on this machine. With a broker configured the
 * private key is the broker's and stays there: this sends it the encrypted
 * copies, gets the data key back, and decrypts the values here.
 */

type Env = Record<string, string | undefined>

/**
 * The broker `zbc secret open` asks for a file outside any zbc project, or in
 * one whose config names none. It is Zabaca's own; a project of anyone else's
 * names its broker in `zbc.config.ts` or with `--broker`.
 */
export const DEFAULT_BROKER_URL = 'https://keys.zabaca.com'

/**
 * An age key named in the environment is used instead of the broker. It is how
 * a broker that is down is worked around (the offline recipient, exported for
 * one command), and how a CI job that still carries `SOPS_AGE_KEY` keeps
 * working while a project moves over. A key merely present in the default
 * `keys.txt` does not count: that file is what the broker replaces.
 */
export function localKeyNamed(env: Env = process.env): boolean {
  return namedLocalKeys(env).length > 0
}

/** The settings of the environment that name an age key. */
export function namedLocalKeys(env: Env = process.env): string[] {
  return ['SOPS_AGE_KEY', 'SOPS_AGE_KEY_FILE', 'SOPS_AGE_KEY_CMD'].filter(
    (name) => (env[name] ?? '').trim() !== '',
  )
}

/** The broker of the project `startDir` is in, read from its zbc.config.ts. */
export async function brokerFor(startDir: string): Promise<KeyBrokerConfig | undefined> {
  let dir = path.resolve(startDir)
  for (;;) {
    const configPath = path.join(dir, 'zbc.config.ts')
    if (await Bun.file(configPath).exists()) {
      const config = (await import(configPath)).default as { keyBroker?: KeyBrokerConfig }
      const broker = config?.keyBroker
      if (!broker) return undefined
      if (typeof broker.url !== 'string' || !/^https?:\/\//.test(broker.url)) {
        throw new Error(`keyBroker.url in ${configPath} must be an http(s) URL`)
      }
      return { ...broker, url: broker.url.replace(/\/+$/, '') }
    }
    const parent = path.dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/** The broker to use for a file under `startDir`, or none when a local key is named. */
export async function activeBroker(
  startDir: string,
  env: Env = process.env,
): Promise<KeyBrokerConfig | undefined> {
  return localKeyNamed(env) ? undefined : brokerFor(startDir)
}

interface Credential {
  headers: Record<string, string>
  /** `/ci` for a run: the path an Access application bypasses. */
  prefix: string
  /** A sign-in can be renewed when the broker refuses it; a run's token cannot. */
  renew?: () => Promise<Credential>
}

function looksLikeJwt(text: string): boolean {
  return /^[\w-]+\.[\w-]+\.[\w-]+$/.test(text)
}

function cloudflared(args: string[], inherit = false): { ok: boolean; out: string } {
  try {
    const proc = Bun.spawnSync(['cloudflared', ...args], {
      stdin: inherit ? 'inherit' : 'ignore',
      stdout: inherit ? 'inherit' : 'pipe',
      stderr: inherit ? 'inherit' : 'pipe',
    })
    return { ok: proc.exitCode === 0, out: inherit ? '' : (proc.stdout?.toString().trim() ?? '') }
  } catch {
    throw new Error(
      'the key broker needs a sign-in, and `cloudflared` is not installed. Install it ' +
        '(https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/), ' +
        'or name an age key in SOPS_AGE_KEY_FILE to open the file without the broker.',
    )
  }
}

function signedIn(broker: KeyBrokerConfig, forceLogin: boolean): Credential {
  let token = forceLogin ? '' : cloudflared(['access', 'token', `-app=${broker.url}`]).out
  if (!looksLikeJwt(token)) {
    console.error(`Signing in to the key broker at ${broker.url} ...`)
    // `access login` prints the token it fetched on stdout. That is dropped:
    // stdout belongs to whatever this command prints (`zbc secret get`), and a
    // token is not something to leave in a terminal's scrollback.
    const login = Bun.spawnSync(['cloudflared', 'access', 'login', broker.url], {
      stdin: 'inherit',
      stdout: 'ignore',
      stderr: 'inherit',
    })
    if (login.exitCode !== 0) throw new Error(`sign-in to ${broker.url} failed`)
    token = cloudflared(['access', 'token', `-app=${broker.url}`]).out
    if (!looksLikeJwt(token)) {
      throw new Error(`signed in to ${broker.url}, but cloudflared returned no token for it`)
    }
  }
  return {
    headers: { 'cf-access-token': token },
    prefix: '',
    renew: forceLogin ? undefined : async () => signedIn(broker, true),
  }
}

/**
 * Who this process is, to the broker. In GitHub Actions it is the run, by the
 * token GitHub mints for it, so the workflow stores nothing. Anywhere else it
 * is the person at the machine, by a Cloudflare Access sign-in.
 */
export async function brokerCredential(
  broker: KeyBrokerConfig,
  env: Env = process.env,
): Promise<Credential> {
  const requestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL
  const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  if (requestUrl && requestToken) {
    const audience = broker.audience ?? new URL(broker.url).origin
    const res = await fetch(`${requestUrl}&audience=${encodeURIComponent(audience)}`, {
      headers: { authorization: `Bearer ${requestToken}` },
    })
    const body = (await res.json().catch(() => null)) as { value?: string } | null
    if (!res.ok || !body?.value) {
      throw new Error(`GitHub refused to mint a token for this run (${res.status})`)
    }
    return { headers: { authorization: `Bearer ${body.value}` }, prefix: '/ci' }
  }
  if (env.GITHUB_ACTIONS === 'true') {
    throw new Error(
      'the key broker identifies a GitHub Actions run by its OIDC token, and this job has none: ' +
        'add `permissions: id-token: write` to the job.',
    )
  }
  const given = env.ZBC_KEY_BROKER_TOKEN?.trim()
  if (given) return { headers: { 'cf-access-token': given }, prefix: '' }
  return signedIn(broker, false)
}

/**
 * Take a person's sign-in now and keep it for this process, for a run that
 * cannot start `cloudflared` later: `zbc plan` holds processes off, and every
 * routed call signs in. A CI run signs in by `fetch` and needs none of this.
 */
export async function keepSignIn(startDir: string, env: Env = process.env): Promise<void> {
  const broker = await activeBroker(startDir, env)
  if (!broker || env.ACTIONS_ID_TOKEN_REQUEST_URL) return
  const token = (await brokerCredential(broker, env)).headers['cf-access-token']
  if (token) env.ZBC_KEY_BROKER_TOKEN = token
}

/** One authenticated call, answered as it came. A refused sign-in is renewed once. */
async function brokerRequest(
  broker: KeyBrokerConfig,
  route: string,
  init: { method?: string; body?: string } = {},
  env: Env = process.env,
): Promise<{ res: Response; refusedSignIn: boolean }> {
  let credential = await brokerCredential(broker, env)
  for (;;) {
    const res = await plainFetch(`${broker.url}${credential.prefix}${route}`, {
      method: init.method ?? 'GET',
      headers: {
        ...credential.headers,
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: init.body,
      // An Access edge answers a token it does not accept with a redirect to
      // its sign-in page. Followed, that is a 200 of HTML.
      redirect: 'manual',
    })
    const refusedSignIn = res.status === 401 || (res.status >= 300 && res.status < 400)
    if (refusedSignIn && credential.renew) {
      credential = await credential.renew()
      continue
    }
    return { res, refusedSignIn }
  }
}

function refusal(
  broker: KeyBrokerConfig,
  res: Response,
  said: string | undefined,
  refusedSignIn: boolean,
) {
  const why =
    said ??
    (refusedSignIn
      ? `the credential sent was not accepted (HTTP ${res.status} from the sign-in in front of it)`
      : `HTTP ${res.status}`)
  return `key broker at ${broker.url}: ${why}`
}

/** One authenticated call for its JSON answer. */
export async function brokerFetch(
  broker: KeyBrokerConfig,
  route: string,
  init: { method?: string; body?: unknown } = {},
  env: Env = process.env,
): Promise<unknown> {
  const { res, refusedSignIn } = await brokerRequest(
    broker,
    route,
    { method: init.method, body: init.body === undefined ? undefined : JSON.stringify(init.body) },
    env,
  )
  const body = (await res.json().catch(() => null)) as { error?: string } | null
  if (!res.ok) throw new Error(refusal(broker, res, body?.error, refusedSignIn))
  return body
}

/** What a module is handed where it asks for the root token the broker holds. */
export const ROOT_HELD_BY_BROKER = 'held-by-the-key-broker'
const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4'
/** The fetch this process started with, which the broker's own calls keep using. */
let plainFetch: (input: string, init?: RequestInit) => Promise<Response> = (input, init) =>
  fetch(input, init)
/** Set while calls are routed: a process routes them once. */
let undoRouting: (() => void) | undefined

/**
 * A module mints a token by calling Cloudflare with the root token it read as
 * a secret. With the root held by the broker there is none to read, and no
 * lesser one can be made (Cloudflare lets no token mint another that can
 * mint). So the module is handed a placeholder, and a call to Cloudflare that
 * carries it is sent to the broker, which makes it with the root. The modules
 * run in this process, so this is done where they call out, and a vendored
 * engine of any age works unchanged. A call the broker refuses is answered in
 * the shape Cloudflare's own refusals have, so the module reports it by name.
 *
 * Returns the way to undo it.
 */
export function routeRootCallsToBroker(
  broker: KeyBrokerConfig,
  env: Env = process.env,
): () => void {
  if (undoRouting) return undoRouting
  const before = globalThis.fetch
  plainFetch = before
  const routed = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : {}))
    const carriesIt = headers.get('authorization') === `Bearer ${ROOT_HELD_BY_BROKER}`
    if (!carriesIt || !target.startsWith(`${CLOUDFLARE_API}/`)) return before(input, init)
    const apiPath = target.slice(CLOUDFLARE_API.length)
    const body = init?.body
    const { res, refusedSignIn } = await brokerRequest(
      broker,
      `/cloudflare${apiPath}`,
      {
        method: init?.method ?? 'GET',
        body: body === undefined || body === null ? undefined : String(body),
      },
      env,
    )
    const text = await res.text()
    let answer: { success?: unknown; error?: string } | null = null
    try {
      answer = JSON.parse(text)
    } catch {}
    // Cloudflare's answer, passed on by the broker, says `success` either way.
    if (answer && typeof answer.success === 'boolean') {
      return new Response(text, {
        status: res.status,
        headers: { 'content-type': 'application/json' },
      })
    }
    return Response.json(
      {
        success: false,
        errors: [{ code: 0, message: refusal(broker, res, answer?.error, refusedSignIn) }],
        result: null,
      },
      { status: res.ok ? 502 : res.status },
    )
  }
  globalThis.fetch = Object.assign(routed, before) as typeof fetch
  undoRouting = () => {
    globalThis.fetch = before
    plainFetch = (input, init) => fetch(input, init)
    undoRouting = undefined
  }
  return undoRouting
}

interface SopsDocument {
  sops?: { age?: Array<{ recipient?: string; enc?: string }> }
  [key: string]: unknown
}

const dataKeys = new Map<string, Buffer>()

/** The file's data key, from the broker. Asked once per file per process. */
export async function unwrapDataKey(
  broker: KeyBrokerConfig,
  doc: SopsDocument,
  env: Env = process.env,
): Promise<Buffer> {
  const wrapped = (doc.sops?.age ?? []).filter(
    (entry): entry is { recipient: string; enc: string } =>
      typeof entry.recipient === 'string' && typeof entry.enc === 'string',
  )
  if (wrapped.length === 0) {
    throw new Error('this file has no age recipient, so a key broker cannot open it')
  }
  const cacheKey = createHash('sha256')
    .update(broker.url)
    .update(wrapped.map((w) => w.enc).join('\n'))
    .digest('hex')
  const cached = dataKeys.get(cacheKey)
  if (cached) return cached

  const answer = (await brokerFetch(
    broker,
    '/unwrap',
    { method: 'POST', body: { wrapped } },
    env,
  )) as {
    key?: string
    dataKey?: string
    outside?: number
  }
  const dataKey = Buffer.from(answer.dataKey ?? '', 'base64')
  if (dataKey.length !== 32) throw new Error(`key broker at ${broker.url} returned no data key`)
  // A broker returns none of its keys and has no backup of them. A file whose
  // every recipient is a broker key is lost with the broker's storage.
  if (answer.outside === 0) {
    console.error(
      `warning: every recipient of this secrets file is a key held by the broker at ${broker.url} ` +
        `("${answer.key}"). If the broker's storage is lost, so is the file. Add one recipient whose ` +
        'private key is kept offline to its .sops.yaml rule and run `sops updatekeys`.',
    )
  }
  dataKeys.set(cacheKey, dataKey)
  return dataKey
}

/** What is said of a value sops holds as a date, and the ways to have it as text again. */
export const STORED_AS_DATE =
  'is stored as a date, which an earlier zbc could make of one written as text. Someone with a ' +
  'key for the file can write the value that was meant, in quotes, with `sops <file>`; with ' +
  'only the broker, take the file from git as it was before the date got in, and set again ' +
  'what changed since.'

const ENCRYPTED = /^ENC\[AES256_GCM,data:(.*),iv:(.+),tag:(.+),type:(.+)\]$/

function decryptValue(ciphertext: string, dataKey: Buffer, keyPath: string[]): unknown {
  const match = ciphertext.match(ENCRYPTED)
  if (!match) throw new Error(`value at ${keyPath.join('.')} is not in sops' format`)
  const [, data, iv, tag, type] = match as unknown as [string, string, string, string, string]
  const decipher = createDecipheriv('aes-256-gcm', dataKey, Buffer.from(iv, 'base64'))
  decipher.setAuthTag(Buffer.from(tag, 'base64'))
  // sops binds each value to where it sits: the key path, joined and ended by ':'.
  decipher.setAAD(Buffer.from(`${keyPath.join(':')}:`))
  let plain: string
  try {
    plain = Buffer.concat([
      decipher.update(Buffer.from(data, 'base64')),
      decipher.final(),
    ]).toString()
  } catch {
    throw new Error(
      `value at ${keyPath.join('.')} did not decrypt: wrong key, or the file was altered`,
    )
  }
  switch (type) {
    case 'str':
      return plain
    case 'int': {
      // Past what a number holds, the digits: rounded would be another secret.
      const number = Number.parseInt(plain, 10)
      return Number.isSafeInteger(number) ? number : plain
    }
    case 'float':
      return Number.parseFloat(plain)
    case 'bool':
      return plain.toLowerCase() === 'true'
    case 'bytes':
      return plain
    case 'time':
      throw new Error(`value at ${keyPath.join('.')} ${STORED_AS_DATE}`)
    default:
      throw new Error(`value at ${keyPath.join('.')} has an unknown sops type "${type}"`)
  }
}

function decryptNode(node: unknown, dataKey: Buffer, keyPath: string[]): unknown {
  if (typeof node === 'string') {
    return node.startsWith('ENC[AES256_GCM,') ? decryptValue(node, dataKey, keyPath) : node
  }
  // A list's positions are not part of the path sops binds a value to.
  if (Array.isArray(node)) return node.map((item) => decryptNode(item, dataKey, keyPath))
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(node)) {
      out[key] = decryptNode(value, dataKey, [...keyPath, key])
    }
    return out
  }
  return node
}

/**
 * The document's values, decrypted with its data key. Each value is
 * authenticated with its key path, so a changed or moved value fails here. The
 * file-level MAC, which also catches a value removed whole, is not checked,
 * as the local-key path (`sops-age`) does not check it either.
 */
export function decryptSopsDocument(doc: SopsDocument, dataKey: Buffer): Record<string, unknown> {
  const { sops: _, ...data } = doc
  return decryptNode(data, dataKey, []) as Record<string, unknown>
}
