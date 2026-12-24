import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import type { KeyBrokerConfig } from '../utils/load-config'
import {
  activeBroker,
  brokerFor,
  DEFAULT_BROKER_URL,
  decryptSopsDocument,
  localKeyNamed,
  namedLocalKeys,
  ROOT_HELD_BY_BROKER,
  routeRootCallsToBroker,
  unwrapDataKey,
} from './key-broker'
import { findSopsConfig } from './recipients'

export async function loadSecrets(envDir: string): Promise<Record<string, string>> {
  const secretsPath = path.join(envDir, 'secrets.yaml')
  const file = Bun.file(secretsPath)

  if (!(await file.exists())) {
    return {}
  }

  const raw = await file.text()
  const parsed = parseYaml(raw)

  // Check if this is a SOPS-encrypted file (has a "sops" key)
  if (parsed?.sops) {
    // A project with a Key Broker asks it for the file's data key and reads no
    // age key from this machine (ADR-0024). An age key named in the
    // environment still opens the file here.
    const broker = await activeBroker(envDir)
    if (broker) {
      return decryptSopsDocument(parsed, await unwrapDataKey(broker, parsed)) as Record<
        string,
        string
      >
    }

    const { decryptSops } = await import('sops-age')
    const decrypted = await decryptSops({ path: secretsPath })

    if (typeof decrypted !== 'object' || decrypted === null) {
      throw new Error(`secrets.yaml in ${envDir} did not decrypt to an object`)
    }

    return decrypted as Record<string, string>
  }

  // Plain YAML (unencrypted) — used in development
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error(`secrets.yaml in ${envDir} is not a valid object`)
  }

  return parsed as Record<string, string>
}

/** The secret a project's broker holds in place of its secrets files. */
async function brokerHeldName(envDir: string): Promise<string | undefined> {
  const name = (await brokerFor(envDir))?.rootToken
  if (name === undefined) return undefined
  if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error('keyBroker.rootToken in zbc.config.ts is the name of a secret')
  }
  return name
}

/** Words as the CLI is about to print them. */
export type Say = (text: string) => string

const asSaid: Say = (text) => text

/**
 * `ctx.secret` calls a key the broker holds "missing from this environment's
 * secrets.yaml", which the file is meant to. This says who holds it and `why`
 * it is not here. Only the words change, where they are printed: the key stays
 * absent, so a module that reads it as optional gets undefined, and an engine a
 * project vendored long ago is covered too.
 */
function heldWording(name: string, why: string): Say {
  const missing = new RegExp(
    `("${name}"(?: is|, which is)) missing from this environment's secrets\\.yaml`,
    'g',
  )
  return (text) => text.replace(missing, `$1 held by the Key Broker (keyBroker.rootToken), ${why}`)
}

/** For a run of modules: changes something only where an age key kept the broker from being asked. */
export async function runWording(
  envDir: string,
  env: Record<string, string | undefined> = process.env,
): Promise<Say> {
  const name = await brokerHeldName(envDir)
  const set = namedLocalKeys(env)
  if (name === undefined || set.length === 0) return asSaid
  const [are, them] = set.length > 1 ? ['are', 'them'] : ['is', 'it']
  return heldWording(
    name,
    `which was not asked because ${set.join(' and ')} ${are} set. ` +
      `Unset ${them} and run again, or set ${name} in the environment.`,
  )
}

/** For `secret get` and `secret exec`, which read the file only: the broker hands its own to no one. */
export async function readWording(envDir: string): Promise<Say> {
  const name = await brokerHeldName(envDir)
  return name === undefined ? asSaid : heldWording(name, 'which never hands it out.')
}

/**
 * `work`, with a failure of it put in `say`'s words. The error is the same
 * object, so its class and what is marked on it stay.
 */
export async function saying<T>(say: Say, work: Promise<T>): Promise<T> {
  try {
    return await work
  } catch (err) {
    if (err instanceof Error && say(err.message) !== err.message) {
      if (err.stack !== undefined) err.stack = say(err.stack)
      err.message = say(err.message)
    }
    throw err
  }
}

/**
 * The secrets a run of modules sees: the file's, and the root token when the
 * project's broker holds it (`keyBroker.rootToken` names the secret). The file
 * then carries none. The modules read a placeholder under that name, and their
 * calls to Cloudflare that carry it are made by the broker
 * (`routeRootCallsToBroker`). A variable of that name in the environment is the
 * root itself and is used as it always was, and with an age key named in the
 * environment the broker is not asked at all: both are the way through when it
 * cannot answer.
 */
export async function loadRunSecrets(
  envDir: string,
  env: Record<string, string | undefined> = process.env,
): Promise<Record<string, string>> {
  const secrets = await loadSecrets(envDir)
  const name = await brokerHeldName(envDir)
  if (name === undefined) return secrets
  const given = env[name]?.trim()
  if (given) return { ...secrets, [name]: given }
  const broker = await activeBroker(envDir, env)
  if (!broker) return secrets
  routeRootCallsToBroker(broker, env)
  return { ...secrets, [name]: ROOT_HELD_BY_BROKER }
}

/**
 * Merge `values` into the environment's secrets.yaml.
 *
 * A file that is encrypted (it has a `sops` block) is only ever written back
 * encrypted, wherever the project's .sops.yaml is and whatever its rules say:
 * `sops set` per key, which keeps the file's recipients, or, for a project with
 * a Key Broker, the whole file encrypted again (`encryptToFile`). A file that
 * is not is encrypted where a .sops.yaml has a rule for it, and written plain
 * only in a project that encrypts nothing (`init --no-sops`), with plaintext
 * never on disk otherwise. The file is replaced whole or left as it was.
 */
export async function writeSecrets(
  projectRoot: string,
  envDir: string,
  values: Record<string, string>,
  opts: { valueViaStdin?: boolean } = {},
): Promise<void> {
  const secretsPath = path.join(envDir, 'secrets.yaml')
  const file = Bun.file(secretsPath)
  const exists = await file.exists()
  const current = exists ? (parseYaml(await file.text()) ?? {}) : {}

  if (current.sops) {
    // `sops set` opens the file with a private key, which a project with a Key
    // Broker does not hold. Encrypting needs only recipients, so the file is
    // read through the broker and written whole. Every value's ciphertext
    // changes, and so does the data key.
    if (await activeBroker(envDir)) {
      const merged = { ...(await loadSecrets(envDir)), ...values }
      await encryptToFile(projectRoot, secretsPath, stringifyYaml(merged))
    } else setEach(projectRoot, secretsPath, values, opts)
    return
  }

  // Missing (or plain, pre-sops) file: merge in memory, encrypt via stdin so
  // plaintext never touches the filesystem.
  const merged = stringifyYaml({ ...current, ...values })
  const config = findSopsConfig(projectRoot)
  const encrypted = config && encryptByRule(projectRoot, config, secretsPath, merged)
  if (encrypted) return replaceFile(secretsPath, encrypted)

  // Plain only where nothing says the project encrypts: not a .sops.yaml of its
  // own, and, for a file with nothing in it yet, no encrypted environment beside
  // it.
  const own = config !== undefined && path.dirname(config) === path.resolve(projectRoot)
  if (own || (Object.keys(current).length === 0 && encryptsAnother(envDir))) {
    throw new Error(noRule(projectRoot, secretsPath))
  }
  replaceFile(secretsPath, merged)
}

/**
 * Encrypt a whole YAML document to `secretsPath`: by the rule .sops.yaml has
 * for it, the project's or one above it in the repository, else to the age
 * recipients the file already has. The plaintext goes to sops on stdin and is
 * never on disk. Needs no private key. Throws with the file as it was when
 * neither can be done.
 */
export async function encryptToFile(
  projectRoot: string,
  secretsPath: string,
  plaintext: string,
): Promise<void> {
  const config = findSopsConfig(projectRoot)
  replaceFile(
    secretsPath,
    (config && encryptByRule(projectRoot, config, secretsPath, plaintext)) ??
      (await encryptAsItIs(projectRoot, secretsPath, plaintext)),
  )
}

const NO_RULE = 'no matching creation rules'

const noRule = (projectRoot: string, secretsPath: string): string => {
  const file = path.relative(projectRoot, secretsPath)
  return (
    `no creation rule in .sops.yaml covers ${file}, so it cannot be written encrypted: ` +
    'nothing was written. Add a rule for it to .sops.yaml and run this again.'
  )
}

function sopsEncrypt(projectRoot: string, args: string[], plaintext: string) {
  return Bun.spawnSync(
    ['sops', ...args, '-e', '--input-type', 'yaml', '--output-type', 'yaml', '/dev/stdin'],
    {
      cwd: projectRoot,
      env: process.env,
      stdin: new TextEncoder().encode(plaintext),
      stderr: 'pipe',
    },
  )
}

/** `plaintext` as `config`'s rule for this file encrypts it, or undefined when it has none. */
function encryptByRule(
  projectRoot: string,
  config: string,
  secretsPath: string,
  plaintext: string,
): Uint8Array | undefined {
  const args = ['--config', config, '--filename-override', secretsPath]
  const proc = sopsEncrypt(projectRoot, args, plaintext)
  if (proc.exitCode === 0) return proc.stdout
  const said = proc.stderr.toString()
  if (said.includes(NO_RULE)) return undefined
  throw new Error(`sops encrypt failed, and nothing was written: ${said}`)
}

/** What a rule must say to encrypt a file the way it already is. */
const KEPT_SETTINGS = [
  'unencrypted_suffix',
  'encrypted_suffix',
  'unencrypted_regex',
  'encrypted_regex',
  'unencrypted_comment_regex',
  'encrypted_comment_regex',
  'mac_only_encrypted',
]
/** Keys that are not age recipients, which the rule below would drop. */
const OTHER_KEYS = ['kms', 'gcp_kms', 'azure_kv', 'hc_vault', 'hckms', 'pgp', 'key_groups']

async function encryptAsItIs(
  projectRoot: string,
  secretsPath: string,
  plaintext: string,
): Promise<Uint8Array> {
  const file = Bun.file(secretsPath)
  const held = (await file.exists()) ? parseYaml(await file.text())?.sops : undefined
  const age: Array<{ recipient: string }> = held?.age ?? []
  if (age.length === 0 || OTHER_KEYS.some((kind) => held[kind]?.length > 0)) {
    throw new Error(noRule(projectRoot, secretsPath))
  }
  const rule: Record<string, unknown> = { age: age.map((entry) => entry.recipient).join(',') }
  for (const setting of KEPT_SETTINGS) {
    if (held[setting] !== undefined) rule[setting] = held[setting]
  }
  // A config of this one rule, public keys only: with a .sops.yaml in reach,
  // sops asks it for a rule even when the recipients are named to it.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-rule-'))
  try {
    const config = path.join(dir, '.sops.yaml')
    fs.writeFileSync(config, JSON.stringify({ creation_rules: [rule] }))
    const proc = sopsEncrypt(projectRoot, ['--config', config], plaintext)
    if (proc.exitCode !== 0) {
      throw new Error(`sops encrypt failed, and nothing was written: ${proc.stderr.toString()}`)
    }
    return proc.stdout
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const unused = () => randomBytes(4).toString('hex')

/** Put `content` at `file` in one step, so no failure leaves half of it. */
function replaceFile(file: string, content: string | Uint8Array): void {
  const exists = fs.existsSync(file)
  // Through a symlink, to the file it names, which is what was read.
  const target = exists ? fs.realpathSync(file) : file
  const temp = `${target}.zbc-${unused()}`
  fs.mkdirSync(path.dirname(target), { recursive: true })
  try {
    fs.writeFileSync(temp, content)
    if (exists) fs.chmodSync(temp, fs.statSync(target).mode)
    fs.renameSync(temp, target)
  } finally {
    fs.rmSync(temp, { force: true })
  }
}

/**
 * `sops set` for every value, on a copy of the encrypted file that takes its
 * place when all of them are in.
 */
function setEach(
  projectRoot: string,
  secretsPath: string,
  values: Record<string, string>,
  opts: { valueViaStdin?: boolean },
): void {
  const target = fs.realpathSync(secretsPath)
  // Named .yaml, which is how sops knows what it is reading.
  const copy = path.join(path.dirname(target), `.secrets-${unused()}.yaml`)
  try {
    fs.copyFileSync(target, copy)
    for (const [key, value] of Object.entries(values)) {
      // On stdin the value is in no process listing. `--value-stdin` is newer
      // than `sops set` itself, so only the caller that asks for it depends on it.
      const proc = opts.valueViaStdin
        ? Bun.spawnSync(['sops', 'set', '--value-stdin', copy, `["${key}"]`], {
            cwd: projectRoot,
            env: process.env,
            stdin: new TextEncoder().encode(JSON.stringify(value)),
            stderr: 'pipe',
          })
        : Bun.spawnSync(['sops', 'set', copy, `["${key}"]`, JSON.stringify(value)], {
            cwd: projectRoot,
            env: process.env,
            stderr: 'pipe',
          })
      if (proc.exitCode !== 0) {
        throw new Error(
          `sops set failed for ${key}, and secrets.yaml is as it was (it is written with one of ` +
            `its own keys, named in SOPS_AGE_KEY_FILE): ${proc.stderr.toString().replaceAll(copy, target)}`,
        )
      }
    }
    fs.renameSync(copy, target)
  } finally {
    fs.rmSync(copy, { force: true })
  }
}

/** Whether another environment of this project has an encrypted secrets.yaml. */
function encryptsAnother(envDir: string): boolean {
  const environments = path.dirname(path.resolve(envDir))
  if (!fs.existsSync(environments)) return false
  return fs.readdirSync(environments).some((name) => {
    const file = path.join(environments, name, 'secrets.yaml')
    return fs.existsSync(file) && /^sops:/m.test(fs.readFileSync(file, 'utf8'))
  })
}

/**
 * The arguments that let `sops <file>` open an encrypted file for editing from
 * the project. sops asks .sops.yaml for a rule even to edit a file that has its
 * recipients, and refuses where none covers it; it is then given a config that
 * names them. `done` removes it.
 */
export async function editingArgs(
  projectRoot: string,
  secretsPath: string,
): Promise<{ args: string[]; done: () => void }> {
  const probe = sopsEncrypt(projectRoot, ['--filename-override', secretsPath], 'probe: probe\n')
  const none = { args: [], done: () => {} }
  if (probe.exitCode === 0 || !probe.stderr.toString().includes(NO_RULE)) return none
  const held = parseYaml(await Bun.file(secretsPath).text())?.sops
  const age: Array<{ recipient: string }> = held?.age ?? []
  if (age.length === 0) return none
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-rule-'))
  const config = path.join(dir, '.sops.yaml')
  const rule = { age: age.map((entry) => entry.recipient).join(',') }
  fs.writeFileSync(config, JSON.stringify({ creation_rules: [rule] }))
  return {
    args: ['--config', config],
    done: () => fs.rmSync(dir, { recursive: true, force: true }),
  }
}

/** One step into a decrypted document: a key of a mapping or a position in a list. */
type PathStep = string | number

const SOPS_PATH_STEP = /\[("(?:[^"\\]|\\.)*"|\d+)\]/y

/**
 * A path into a document, in sops' own syntax (`["db"]["password"]`,
 * `["hosts"][0]`) or, for the plain case, dotted (`db.password`). A dotted
 * segment is a list position where the value there is a list.
 */
export function parseDocumentPath(text: string): PathStep[] {
  const trimmed = text.trim()
  if (trimmed === '') throw new Error('the path to extract is empty')
  if (!trimmed.startsWith('[')) return trimmed.split('.')
  const steps: PathStep[] = []
  let at = 0
  while (at < trimmed.length) {
    SOPS_PATH_STEP.lastIndex = at
    const match = SOPS_PATH_STEP.exec(trimmed)
    if (!match) {
      throw new Error(
        `cannot read the path "${text}" at "${trimmed.slice(at)}": expected ["key"] or [0]`,
      )
    }
    const raw = match[1] as string
    steps.push(raw.startsWith('"') ? (JSON.parse(raw) as string) : Number(raw))
    at = SOPS_PATH_STEP.lastIndex
  }
  return steps
}

/** The value at `steps`, or an error naming the first step that is not there. */
export function valueAt(document: unknown, steps: PathStep[]): unknown {
  let node = document
  const walked: string[] = []
  for (const step of steps) {
    walked.push(String(step))
    const present = Array.isArray(node)
      ? /^\d+$/.test(String(step)) && Number(step) < node.length
      : node !== null && typeof node === 'object' && Object.hasOwn(node, step)
    if (!present) throw new Error(`nothing at ${walked.join('.')} in this file`)
    node = (node as Record<string, unknown>)[String(step)]
  }
  return node
}

export interface OpenedFile {
  document: Record<string, unknown>
  via: 'local key' | 'key broker'
}

/**
 * Any sops file with age recipients, opened to its decrypted document, whether
 * or not the directory it is in is a zbc project.
 *
 * An age key on this machine that opens the file is used first. When none
 * does, and none is named in the environment (a key named there is the
 * person's choice and is not second-guessed by a browser sign-in), the Key
 * Broker opens it: the one given, else the nearest `zbc.config.ts`'s, else
 * Zabaca's.
 */
export async function openSopsFile(
  file: string,
  opts: { broker?: string; env?: Record<string, string | undefined> } = {},
): Promise<OpenedFile> {
  const env = opts.env ?? process.env
  const secretsPath = path.resolve(file)
  const source = Bun.file(secretsPath)
  if (!(await source.exists())) throw new Error(`${file} does not exist`)
  // The parser's own message quotes the offending line, which in a plaintext
  // file is a secret. What is said is fixed.
  const notSops = new Error(
    `${file} is not a sops-encrypted YAML or JSON file (dotenv and ini formats are not supported)`,
  )
  let parsed: unknown
  try {
    parsed = parseYaml(await source.text())
  } catch {
    throw notSops
  }
  if (typeof parsed !== 'object' || parsed === null || !('sops' in parsed)) throw notSops
  const document = parsed as {
    sops?: { age?: Array<{ recipient?: string; enc?: string }> }
    [key: string]: unknown
  }
  if (!Array.isArray(document.sops?.age) || document.sops.age.length === 0) {
    throw new Error(`${file} has no age recipient: only age-encrypted files can be opened`)
  }

  try {
    const { decryptSops } = await import('sops-age')
    const decrypted = await decryptSops({ path: secretsPath })
    if (typeof decrypted !== 'object' || decrypted === null) {
      throw new Error(`${file} did not decrypt to a document`)
    }
    return { document: decrypted as Record<string, unknown>, via: 'local key' }
  } catch {
    // Not reported: sops-age's message can carry the start of a key it read.
  }

  if (localKeyNamed(env)) {
    throw new Error(
      `the age key named in the environment did not open ${file}; unset SOPS_AGE_KEY, ` +
        'SOPS_AGE_KEY_FILE and SOPS_AGE_KEY_CMD to open it through the broker',
    )
  }

  let broker: KeyBrokerConfig
  if (opts.broker !== undefined) {
    if (!/^https?:\/\//.test(opts.broker)) throw new Error('--broker must be an http(s) URL')
    broker = { url: opts.broker.replace(/\/+$/, '') }
  } else {
    // A config that cannot be read (a fresh clone has no node_modules for it to
    // import) is not guessed past: it may name a different broker than the
    // default, and the request would go to one that does not hold its keys.
    let configured: KeyBrokerConfig | undefined
    try {
      configured = await brokerFor(path.dirname(secretsPath))
    } catch (err) {
      throw new Error(
        `cannot read the nearest zbc.config.ts to find its key broker (${(err as Error).message}); ` +
          'run `bun install` there, or name the broker with --broker <url>',
        { cause: err },
      )
    }
    broker = configured ?? { url: DEFAULT_BROKER_URL }
  }
  console.error(
    `No age key on this machine opens ${file}; asking the key broker at ${broker.url} ...`,
  )
  return {
    document: decryptSopsDocument(document, await unwrapDataKey(broker, document, env)),
    via: 'key broker',
  }
}
