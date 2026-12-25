import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as age from 'age-encryption'
import { type Document, parse as parseYaml, parseDocument, stringify as stringifyYaml } from 'yaml'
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
  STORED_AS_DATE,
  unwrapDataKey,
} from './key-broker'
import { differences, exact, outline, yamlForSops } from './faithful'
import { awaitsAgeKey, findSopsConfig } from './recipients'
import { datePaths, plainPaths, unreadablePattern, unsealed, whyPlain } from './sealed'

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
 * encrypted, to the recipients and with the settings it already has, wherever
 * the project's .sops.yaml is and whatever its rules say: `sops set` per key,
 * or the whole file encrypted again (`encryptToFile`) for a project with a Key
 * Broker, and for a sops too old to take a value on stdin. A file that is not is
 * encrypted where a .sops.yaml has a rule for it, and written plain only in a
 * project that encrypts nothing (`init --no-sops`). No value is ever in an
 * argument or a plaintext file, what sops wrote is read before it takes the
 * file's place (`refuseUnfit`), and the file is replaced whole or left as it was.
 */
export async function writeSecrets(
  projectRoot: string,
  envDir: string,
  values: Record<string, string>,
): Promise<void> {
  const secretsPath = path.join(envDir, 'secrets.yaml')
  const exists = await Bun.file(secretsPath).exists()
  const current = await readDocument(secretsPath)

  if (current.sops) {
    // `sops set` opens the file with a private key, which a project with a Key
    // Broker does not hold. Encrypting needs only recipients, so the file is
    // read and written whole. Every value's ciphertext changes, and so does the
    // data key.
    const broker = await activeBroker(envDir)
    if (broker || !takesValueOnStdin()) {
      if (!broker && !ageOnly(current.sops)) throw new Error(OLD_SOPS)
      const held = await valuesToRewrite(projectRoot, secretsPath, current, broker, values)
      await encryptToFile(projectRoot, secretsPath, { ...held, ...values })
    } else setEach(projectRoot, secretsPath, current, values)
    return
  }

  const before = exists ? await Bun.file(secretsPath).text() : ''
  const { content, config } = await startFile(projectRoot, envDir, current, values)
  if (!config) {
    replaceFile(secretsPath, content)
    return
  }
  replaceSealed(projectRoot, secretsPath, content)
  sayCommentsGone(projectRoot, secretsPath, before)
  if (exists && path.dirname(config) !== path.resolve(projectRoot)) {
    console.log(
      `  ${path.relative(projectRoot, secretsPath)} is now encrypted, by the rule in ` +
        `${path.relative(projectRoot, config)}.`,
    )
  }
}

/**
 * A file that is not encrypted (there may be none), with `values` in it:
 * encrypted by the rule `config` has for it, or plain where nothing says the
 * project encrypts. Throws where it can be neither, and writes nothing.
 */
async function startFile(
  projectRoot: string,
  envDir: string,
  current: Record<string, any>,
  values: Record<string, string>,
): Promise<{ content: string | Uint8Array; config?: string }> {
  const secretsPath = path.join(envDir, 'secrets.yaml')
  // Merged in memory and encrypted from stdin, so plaintext never touches the
  // filesystem.
  const merged = { ...current, ...values }
  const plaintext = yamlForSops(merged)
  const config = findSopsConfig(projectRoot)
  const encrypted = config && encryptByRule(projectRoot, config, secretsPath, plaintext)
  if (encrypted) {
    const written = refuseUnfit(projectRoot, secretsPath, encrypted)
    await assertReadsAsMeant(projectRoot, secretsPath, plaintext, merged, written)
    return { content: encrypted, config }
  }

  // Plain only where nothing says the project encrypts: not a .sops.yaml of its
  // own, and, for a file with nothing in it yet, no encrypted environment beside
  // it.
  const own = config !== undefined && path.dirname(config) === path.resolve(projectRoot)
  if (own || (Object.keys(current).length === 0 && encryptsAnother(envDir))) {
    throw new Error(noRule(projectRoot, secretsPath))
  }
  return { content: stringifyYaml(merged) }
}

/**
 * Before a person is asked for `keys`: what would stop the write, said while
 * there is nothing typed to lose.
 */
export async function assertWritable(
  projectRoot: string,
  envDir: string,
  keys: string[],
): Promise<void> {
  const secretsPath = path.join(envDir, 'secrets.yaml')
  const current = await readDocument(secretsPath)
  if (!current.sops) {
    // The write itself, with a stand-in for each value, kept nowhere.
    const probes = Object.fromEntries(keys.map((key) => [key, 'probe']))
    await startFile(projectRoot, envDir, current, probes)
    return
  }
  const broker = await activeBroker(envDir)
  if (broker || !takesValueOnStdin()) {
    if (!broker && !ageOnly(current.sops)) throw new Error(OLD_SOPS)
    const replaced = Object.fromEntries(keys.map((key) => [key, '']))
    await valuesToRewrite(projectRoot, secretsPath, current, broker, replaced)
  } else refuseDamaged(projectRoot, secretsPath, current)
}

/**
 * The values `secret edit` shows, and writes back whole: exact, and from a file
 * that is as sops left it.
 */
export async function secretsToEdit(
  projectRoot: string,
  envDir: string,
): Promise<Record<string, unknown>> {
  const secretsPath = path.join(envDir, 'secrets.yaml')
  const current = await readDocument(secretsPath)
  if (!current.sops) return current
  return valuesToRewrite(projectRoot, secretsPath, current, await activeBroker(envDir))
}

/**
 * An encrypted file's values, for writing it whole. sops decrypts them, so that
 * a file whose MAC does not match its values is refused as `sops set` refuses it,
 * and none is rounded on the way. With a broker, sops is given the file with its
 * data key wrapped to a key made for this read.
 *
 * A date does not come back as the text it was made of, so a file holding one is
 * refused, unless the write is to put a value of `replaced` in its place.
 */
async function valuesToRewrite(
  projectRoot: string,
  secretsPath: string,
  current: Record<string, any>,
  broker: Awaited<ReturnType<typeof activeBroker>>,
  replaced: Record<string, string> = {},
): Promise<Record<string, unknown>> {
  refuseDamaged(projectRoot, secretsPath, current)
  const dates = datePaths(current).filter(([key]) => !Object.hasOwn(replaced, key!))
  if (dates.length > 0) {
    const named = dates.map((keys) => keys.join('.')).join(', ')
    throw new Error(
      `nothing was written: ${named} in ${path.relative(projectRoot, secretsPath)} ` +
        STORED_AS_DATE,
    )
  }
  const env = sopsEnv()
  let input: Uint8Array | undefined
  if (broker) {
    const identity = await age.generateIdentity()
    const dataKey = await unwrapDataKey(broker, current as Parameters<typeof unwrapDataKey>[1])
    const encrypter = new age.Encrypter()
    const recipient = await age.identityToRecipient(identity)
    encrypter.addRecipient(recipient)
    const enc = age.armor.encode(await encrypter.encrypt(new Uint8Array(dataKey)))
    const text = await Bun.file(secretsPath).text()
    input = new TextEncoder().encode(rekeyed(text, current.sops, { recipient, enc }))
    env['SOPS_AGE_KEY'] = identity
  }
  const proc = Bun.spawnSync(
    ['sops', '-d', '--input-type', 'yaml', '--output-type', 'json'].concat(
      input ? '/dev/stdin' : secretsPath,
    ),
    { cwd: input ? os.tmpdir() : projectRoot, env, stdin: input ?? 'ignore', stderr: 'pipe' },
  )
  if (proc.exitCode !== 0) throw new Error(notRead(projectRoot, secretsPath, proc))
  return exact(parseYaml(proc.stdout.toString(), { intAsBigInt: true }) ?? {})
}

/** Why `sops -d` failed, without its words: they can quote a value of the file. */
function notRead(
  projectRoot: string,
  secretsPath: string,
  proc: { exitCode: number | null; stderr: { toString(): string } },
): string {
  const said = proc.stderr.toString()
  const file = path.relative(projectRoot, secretsPath)
  const why = said.includes('MAC mismatch')
    ? 'its MAC does not match its values, so something other than sops changed it (merging two ' +
      'branches does). Someone with a key for the file can check the values and, trusting them, ' +
      `\`sops --ignore-mac ${file}\` and save a change; with only the broker, take the file ` +
      'from git as it was before that change, and set again what changed since'
    : said.includes('Failed to get the data key')
      ? 'none of the keys it is encrypted to is on this machine (name one with SOPS_AGE_KEY_FILE)'
      : `\`sops -d ${file} > /dev/null\` shows why`
  return `sops could not read ${file} (exit ${proc.exitCode}), so nothing was written: ${why}.`
}

/** `text`, a sops file, with `key` as the one key of its `sops` block and no value touched. */
function rekeyed(text: string, held: Record<string, any>, key: Record<string, string>): string {
  const pairs = (parseDocument(text).contents as any).items
  const block = pairs.find((pair: any) => pair.key.value === 'sops')
  const sops: Record<string, unknown> = { ...held, age: [key] }
  for (const kind of ['pgp', 'shamir_threshold', ...OTHER_KEYS]) delete sops[kind]
  return (
    text.slice(0, block.key.range[0]) +
    `sops: ${JSON.stringify(sops)}\n` +
    text.slice(block.value.range[2])
  )
}

/**
 * Encrypt a whole document to `secretsPath`: a file already encrypted, to the
 * recipients and with the settings it has; any other, by the rule .sops.yaml has
 * for it, the project's or one above it in the repository. The plaintext goes to
 * sops on stdin and is never on disk. Needs no private key. Throws with the file
 * as it was when it cannot be done, when a value would be left plain, or when
 * sops would read one as other than what was meant.
 */
export async function encryptToFile(
  projectRoot: string,
  secretsPath: string,
  document: Record<string, unknown> | Document,
): Promise<void> {
  const before = await readDocument(secretsPath)
  const text = before.sops ? await Bun.file(secretsPath).text() : ''
  const plaintext = yamlForSops(document)
  const meant = exact(
    typeof document.toJS === 'function' ? (document as Document).toJS() : document,
  )
  const config = before.sops ? undefined : findSopsConfig(projectRoot)
  const encrypted = before.sops
    ? encryptAsItIs(projectRoot, secretsPath, before.sops, plaintext)
    : config && encryptByRule(projectRoot, config, secretsPath, plaintext)
  if (!encrypted) throw new Error(noRule(projectRoot, secretsPath))
  const held = before.sops ? before : undefined
  const written = refuseUnfit(projectRoot, secretsPath, encrypted, held)
  await assertReadsAsMeant(projectRoot, secretsPath, plaintext, meant, written)
  replaceSealed(projectRoot, secretsPath, encrypted, held)
  sayCommentsGone(projectRoot, secretsPath, text)
}

/** A file written whole is written from its values, which carry no comments. */
function sayCommentsGone(projectRoot: string, secretsPath: string, before: string): void {
  if (!/^\s*#/m.test(before.split(/^sops:/m)[0]!)) return
  console.warn(
    `⚠ The comments ${path.relative(projectRoot, secretsPath)} had were not kept: it was ` +
      'written whole.',
  )
}

/**
 * Throw unless sops reads `plaintext` as what was `meant`, value and type. Asked
 * by encrypting the same text, with the same settings, to a key made for this and
 * gone after it, and reading that as zbc reads the file: the file itself may be
 * encrypted to no key this machine holds. `written`, which is to be the file, has
 * to show the same paths, types and lengths.
 */
async function assertReadsAsMeant(
  projectRoot: string,
  secretsPath: string,
  plaintext: string,
  meant: unknown,
  written: Record<string, any>,
): Promise<void> {
  const file = path.relative(projectRoot, secretsPath)
  const identity = await age.generateIdentity()
  const rule = { age: await age.identityToRecipient(identity), ...keptSettings(written.sops) }
  const copy = parseYaml(new TextDecoder().decode(encryptWith(projectRoot, rule, plaintext)))
  const decrypter = new age.Decrypter()
  decrypter.addIdentity(identity)
  const dataKey = await decrypter.decrypt(age.armor.decode(copy.sops.age[0].enc), 'uint8array')
  let read: unknown
  try {
    read = decryptSopsDocument(copy, Buffer.from(dataKey))
  } catch (err) {
    throw new Error(
      `nothing was written: sops would store a value of ${file} as something zbc cannot read ` +
        `back (${(err as Error).message}).`,
      { cause: err },
    )
  }
  const changed = differences(meant, read)
  if (changed.length > 0) {
    // Past what a number holds, zbc can read back only an encrypted one.
    const long = changed.some(
      (at) => typeof at.split('.').reduce<any>((node, step) => node?.[step], meant) === 'bigint',
    )
    throw new Error(
      `nothing was written: sops would read ${changed.join(', ')} in ${file} as something ` +
        'other than what was given.' +
        (long
          ? ' A long number that is left unencrypted has to be in quotes: it is the same value ' +
            'to sops, so quoting it by hand in the file keeps the file valid.'
          : ''),
    )
  }
  if (outline(written) !== outline(copy)) {
    throw new Error(
      `nothing was written: sops made two different files of the same text (${file}).`,
    )
  }
}

/** The file as YAML, or `{}` for none. A parser's message would quote the file. */
async function readDocument(secretsPath: string): Promise<Record<string, any>> {
  const file = Bun.file(secretsPath)
  if (!(await file.exists())) return {}
  try {
    return exact(parseYaml(await file.text(), { intAsBigInt: true }) ?? {})
  } catch {
    throw new Error(`${secretsPath} is not valid YAML: nothing was written.`)
  }
}

const NO_RULE = 'no matching creation rules'
const OLD_SOPS =
  'zbc hands sops a value on stdin, never in its arguments, which takes sops 3.11 or later; an ' +
  'older one can only write a file encrypted to age keys and no other: upgrade sops. Nothing ' +
  'was written.'

/**
 * sops adds the keys named in these to what it encrypts to, over the rule it was
 * given: a write would go to someone's own keys and not to the file's.
 */
const RECIPIENT_VARIABLES = [
  'SOPS_AGE_RECIPIENTS',
  'SOPS_PGP_FP',
  'SOPS_KMS_ARN',
  'SOPS_GCP_KMS_IDS',
  'SOPS_AZURE_KEYVAULT_URL',
  'SOPS_AZURE_KEYVAULT_URLS',
  'SOPS_VAULT_URIS',
  'SOPS_HUAWEICLOUD_KMS_IDS',
]

/** The environment every sops that writes is run in. */
function sopsEnv(): Record<string, string | undefined> {
  const env = { ...process.env }
  for (const name of RECIPIENT_VARIABLES) delete env[name]
  return env
}

/** Whether `sops set` takes its value on stdin (3.11 and later). */
function takesValueOnStdin(): boolean {
  const help = Bun.spawnSync(['sops', 'set', '--help'], { env: sopsEnv(), stderr: 'pipe' })
  return `${help.stdout}${help.stderr}`.includes('value-stdin')
}

const noRule = (projectRoot: string, secretsPath: string): string => {
  const file = path.relative(projectRoot, secretsPath)
  return (
    `no creation rule in .sops.yaml covers ${file}, so it cannot be written encrypted: ` +
    'nothing was written. Add a rule for it to .sops.yaml and run this again.'
  )
}

/** The keys a `sops` block is encrypted to, without what changes from one write to the next. */
function keysOf(held: Record<string, any>): string {
  const kinds = ['age', 'pgp', ...OTHER_KEYS].map((kind) =>
    ((held[kind] ?? []) as unknown[])
      .map((entry) =>
        // A field sops writes empty is the same as one the file does not have.
        JSON.stringify(entry, (name, value) =>
          name === 'enc' || name === 'created_at' || value === '' || value === null
            ? undefined
            : value,
        ),
      )
      .sort(),
  )
  return JSON.stringify(kinds)
}

/** What to say of a file whose own pattern zbc cannot judge its values by. */
function unreadable(file: string, settings: Record<string, any>): string | undefined {
  const found = unreadablePattern(settings)
  if (!found) return undefined
  return (
    `zbc cannot read the ${found.setting} of ${file}, ${found.pattern} (sops takes Go syntax ` +
    'such as (?i), which zbc does not), so it cannot tell which values are meant to be plain: ' +
    'nothing was written. Change the file with `sops` itself, or encrypt it again with a ' +
    'pattern written without that syntax ([Ss] in place of (?i), for one).'
  )
}

/**
 * Throw, naming the keys and nothing else, when `encrypted` is not fit to be the
 * file: not a sops file, encrypted to other keys than `before`, the encrypted
 * file it replaces, or holding a value its settings do not leave plain. Without
 * a `before`, only sops's default suffix leaves a value plain.
 */
function refuseUnfit(
  projectRoot: string,
  secretsPath: string,
  encrypted: Uint8Array,
  before?: Record<string, any>,
): Record<string, any> {
  const file = path.relative(projectRoot, secretsPath)
  let written: Record<string, any> | undefined
  try {
    written = parseYaml(new TextDecoder().decode(encrypted))
  } catch {}
  if (!written?.sops) {
    throw new Error(`sops did not write an encrypted file, so nothing was written to ${file}.`)
  }
  if (before && keysOf(written.sops) !== keysOf(before.sops)) {
    throw new Error(
      `sops encrypted to other keys than ${file} has, so nothing was written. Look for a ` +
        'setting of sops on this machine that names keys (a SOPS_ variable, or a wrapper).',
    )
  }
  const { sops: _, ...values } = written
  // Settings that leave every value plain are ones that miss the file, not ones
  // that keep a few of its values readable.
  const sealed = JSON.stringify(values).includes('"ENC[AES256_GCM,')
  const plain = unsealed(written, sealed ? before?.sops : {}, before)
  if (plain.length === 0) return written
  const why = before
    ? "The file's own settings leave them so (encrypted_regex, or a suffix). Put it back as it " +
      'was before it lost its encryption (git has it), and replace each at its provider.'
    : 'The rule it was encrypted by leaves them plain (encrypted_regex, or a suffix): put a ' +
      'rule for this file, without that, ahead of it in .sops.yaml.'
  throw new Error(
    (before && unreadable(file, before.sops)) ??
      `nothing was written: ${plain.join(', ')} would be left unencrypted in ${file}. ${why}`,
  )
}

/**
 * `written` takes the place of `secretsPath`, once it is found fit to, and each
 * value it newly holds unencrypted is named, with why.
 */
function replaceSealed(
  projectRoot: string,
  secretsPath: string,
  written: string | Uint8Array,
  before?: Record<string, any>,
): void {
  const content = typeof written === 'string' ? new TextEncoder().encode(written) : written
  const document = refuseUnfit(projectRoot, secretsPath, content, before)
  replaceFile(secretsPath, content)
  for (const keys of plainPaths(document)) {
    const value = keys.reduce<any>((node, step) => node[step], document)
    if (value === keys.reduce<any>((node, step) => node?.[step], before)) continue
    console.warn(
      `⚠ ${keys.join('.')} is stored unencrypted in ${path.relative(projectRoot, secretsPath)}, ` +
        `because ${whyPlain(keys, document.sops)}.`,
    )
  }
}

/** A file with a plain value in it is one sops cannot write, and would print. */
function refuseDamaged(
  projectRoot: string,
  secretsPath: string,
  current: Record<string, any>,
): void {
  const plain = unsealed(current, current.sops, current)
  if (plain.length === 0) return
  const file = path.relative(projectRoot, secretsPath)
  throw new Error(
    unreadable(file, current.sops) ??
      `${file} holds values that are not encrypted (${plain.join(', ')}), as an earlier zbc ` +
        'could write them: nothing was written. Put the file back as it was before them (git ' +
        'has it), and replace each at its provider.',
  )
}

function sopsEncrypt(projectRoot: string, args: string[], plaintext: string) {
  return Bun.spawnSync(
    ['sops', ...args, '-e', '--input-type', 'yaml', '--output-type', 'yaml', '/dev/stdin'],
    {
      cwd: projectRoot,
      env: sopsEnv(),
      stdin: new TextEncoder().encode(plaintext),
      stderr: 'pipe',
    },
  )
}

/** sops's output, or undefined when the config of `args` has no rule for the file. */
function encrypt(projectRoot: string, args: string[], plaintext: string): Uint8Array | undefined {
  const proc = sopsEncrypt(projectRoot, args, plaintext)
  if (proc.exitCode === 0) return proc.stdout
  // sops's message can quote what it was given, so it is only ever shown from a
  // run on nothing secret.
  const probe = sopsEncrypt(projectRoot, args, 'probe: probe\n')
  const said = probe.stderr.toString()
  if (probe.exitCode === 0) {
    throw new Error(
      `sops could not encrypt this document (exit ${proc.exitCode}; its message is held back, ` +
        'since it can quote a value). Nothing was written.',
    )
  }
  if (said.includes(NO_RULE)) return undefined
  throw new Error(`sops encrypt failed, and nothing was written: ${said}`)
}

/** `plaintext` as `config`'s rule for this file encrypts it, or undefined when it has none. */
const encryptByRule = (
  projectRoot: string,
  config: string,
  secretsPath: string,
  plaintext: string,
): Uint8Array | undefined => {
  if (awaitsAgeKey(config, secretsPath)) throw new Error(noKey(projectRoot, config))
  return encrypt(projectRoot, ['--config', config, '--filename-override', secretsPath], plaintext)
}

/** What to do about a rule with no key in it. The rule's own words are not repeated. */
function noKey(projectRoot: string, config: string): string {
  const keys =
    process.platform === 'darwin'
      ? '"$HOME/Library/Application Support/sops/age/keys.txt"'
      : '~/.config/sops/age/keys.txt'
  const file = path.relative(projectRoot, config)
  return (
    `nothing was written, because ${file} has no age public key yet: make one with ` +
    `\`mkdir -p ${keys.replace('/keys.txt', '')} && age-keygen -o ${keys}\` (if that file exists, ` +
    `\`age-keygen -y\` on it prints the public key), then put the "age1..." public key in place ` +
    `of the placeholder line in ${file}.`
  )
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
/** Keys the rule below does not carry over. */
const OTHER_KEYS = ['kms', 'gcp_kms', 'azure_kv', 'hc_vault', 'hckms', 'key_groups']

/** Encrypted to age keys and no other, which an age key on this machine can open for zbc. */
const ageOnly = (held: Record<string, any>): boolean =>
  held.age?.length > 0 && !['pgp', ...OTHER_KEYS].some((kind) => held[kind]?.length > 0)

/** Encrypted to the recipients and with the settings of `held`, a file's `sops` block. */
function encryptAsItIs(
  projectRoot: string,
  secretsPath: string,
  held: Record<string, any>,
  plaintext: string,
): Uint8Array {
  const keys: Array<{ recipient: string }> = held.age ?? []
  const pgp: Array<{ fp: string }> = held.pgp ?? []
  if (keys.length + pgp.length === 0 || OTHER_KEYS.some((kind) => held[kind]?.length > 0)) {
    throw new Error(
      `${path.relative(projectRoot, secretsPath)} is encrypted with keys zbc cannot write it ` +
        'back to (it can for age and PGP recipients): nothing was written. Change it with ' +
        '`sops` and one of its keys.',
    )
  }
  const rule: Record<string, unknown> = keptSettings(held)
  if (keys.length > 0) rule['age'] = keys.map((entry) => entry.recipient).join(',')
  if (pgp.length > 0) rule['pgp'] = pgp.map((entry) => entry.fp).join(',')
  return encryptWith(projectRoot, rule, plaintext)
}

const keptSettings = (held: Record<string, any>): Record<string, unknown> =>
  Object.fromEntries(
    KEPT_SETTINGS.filter((setting) => held[setting] !== undefined).map((setting) => [
      setting,
      held[setting],
    ]),
  )

/**
 * `plaintext` encrypted by `rule` alone, which names public keys: with a
 * .sops.yaml in reach, sops asks it for a rule even when the recipients are
 * named to it.
 */
function encryptWith(
  projectRoot: string,
  rule: Record<string, unknown>,
  plaintext: string,
): Uint8Array {
  return inScratch((dir) => {
    const config = path.join(dir, '.sops.yaml')
    fs.writeFileSync(config, JSON.stringify({ creation_rules: [rule] }))
    return encrypt(projectRoot, ['--config', config], plaintext)!
  })
}

/** `work` in a new folder outside the project, gone afterwards. */
function inScratch<T>(work: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-sops-'))
  try {
    return work(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/** Put `content` at `file` in one step, so no failure leaves half of it. */
function replaceFile(file: string, content: string | Uint8Array): void {
  const exists = fs.existsSync(file)
  // Through a symlink, to the file it names, which is what was read.
  const target = exists ? fs.realpathSync(file) : file
  const temp = `${target}.zbc-${randomBytes(4).toString('hex')}`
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
 * place when all of them are in. The copy is outside the project, so a run that
 * is stopped leaves nothing to commit.
 */
function setEach(
  projectRoot: string,
  secretsPath: string,
  current: Record<string, any>,
  values: Record<string, string>,
): void {
  refuseDamaged(projectRoot, secretsPath, current)
  const written = inScratch((dir) => {
    // Named .yaml, which is how sops knows what it is reading.
    const copy = path.join(dir, 'secrets.yaml')
    fs.copyFileSync(secretsPath, copy)
    for (const [key, value] of Object.entries(values)) {
      // On stdin, so the value is in no process listing.
      const proc = Bun.spawnSync(['sops', 'set', '--value-stdin', copy, `["${key}"]`], {
        cwd: projectRoot,
        env: sopsEnv(),
        stdin: new TextEncoder().encode(JSON.stringify(value)),
        stderr: 'pipe',
      })
      if (proc.exitCode !== 0) throw new Error(setFailed(projectRoot, secretsPath, key, proc))
    }
    return fs.readFileSync(copy)
  })
  replaceSealed(projectRoot, secretsPath, written, current)
}

/** Why `sops set` failed, without its words: they can quote a value of the file. */
function setFailed(
  projectRoot: string,
  secretsPath: string,
  key: string,
  proc: { exitCode: number | null; stderr: { toString(): string } },
): string {
  const said = proc.stderr.toString()
  const file = path.relative(projectRoot, secretsPath)
  const why = said.includes('Failed to get the data key')
    ? 'none of the keys it is encrypted to is on this machine (name one with SOPS_AGE_KEY_FILE)'
    : `\`sops -d ${file} > /dev/null\` shows why`
  return `sops set failed for ${key} (exit ${proc.exitCode}), and ${file} is as it was: ${why}.`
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
 * `sops <file>` on an encrypted secrets file, for `secret edit`: `open` is given
 * sops's arguments, for a copy outside the project, and the environment to run it
 * in, and answers its exit code.
 * The copy takes the file's place only when sops succeeded and left nothing
 * plain.
 */
export async function editInPlace(
  projectRoot: string,
  secretsPath: string,
  open: (args: string[], env: Record<string, string | undefined>) => Promise<number>,
): Promise<number> {
  const current = await readDocument(secretsPath)
  if (current.sops) refuseDamaged(projectRoot, secretsPath, current)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-sops-'))
  try {
    const copy = path.join(dir, 'secrets.yaml')
    fs.copyFileSync(secretsPath, copy)
    // sops asks a .sops.yaml for a rule even to edit a file that has its
    // recipients. No rule of the project's is for the copy, and none may change
    // the file's keys, so it gets one that only lets sops open it.
    const config = path.join(dir, '.sops.yaml')
    const keys: Array<{ recipient: string }> = current.sops?.age ?? []
    const rule = keys.length > 0 ? { age: keys.map((entry) => entry.recipient).join(',') } : {}
    fs.writeFileSync(config, JSON.stringify({ creation_rules: [rule] }))
    const code = await open(['--config', config, copy], sopsEnv())
    if (code === 0) replaceSealed(projectRoot, secretsPath, fs.readFileSync(copy), current)
    return code
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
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
