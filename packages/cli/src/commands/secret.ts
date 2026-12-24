import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { defineCommand } from 'citty'
import { stringify as stringifyYaml } from 'yaml'
import {
  decryptSubmission,
  decryptWithDocumentKey,
  type EncryptedDocument,
  encryptWithDocumentKey,
  generateChannelKeypair,
  generateDocumentKey,
  pairingCode,
  type SubmissionPayload,
} from '../../templates/apps/secret-relay/src/crypto'
import { resolveSecret } from '../../templates/infra/src/context'
import { applyEnvironment } from '../engine/apply'
import { discoverInstances } from '../engine/discover'
import { activeBroker, brokerFetch, brokerFor } from '../engine/key-broker'
import {
  assertWritable,
  editInPlace,
  encryptToFile,
  secretsToEdit,
  loadSecrets,
  readWording,
  openSopsFile,
  parseDocumentPath,
  valueAt,
  writeSecrets,
} from '../engine/secrets'
import { findProjectRoot } from '../utils/find-project-root'
import { refuseExtraArguments } from '../utils/extra-arguments'
import { loadConfig } from '../utils/load-config'
import { passthrough } from '../utils/passthrough'
import { isVendorMode, VENDOR_PREFIX } from '../utils/subtree'

const POLL_INTERVAL_MS = 250

/**
 * Best-effort browser open, only when a human is plausibly at this terminal
 * (TTY). Remote/CI/agent sessions just get the printed URL. Never fails the
 * request: the URL is always printed first.
 */
function tryOpenBrowser(url: string): void {
  if (!process.stdout.isTTY) return
  const cmd =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open'
  try {
    Bun.spawn([cmd, url], { stdout: 'ignore', stderr: 'ignore' })
  } catch {
    // printed URL is the fallback
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Find the project's Secret Relay and converge it through the normal apply
 * graph (outputs are per-run, not persisted — ADR-0003), returning its
 * deployUrl. Prefers a `secret-relay` instance in production, then any env.
 */
async function resolveRelayUrl(projectRoot: string): Promise<string> {
  const environmentsDir = path.join(projectRoot, 'packages/infra/environments')
  const envDirs = Array.from(
    new Bun.Glob('*/').scanSync({ cwd: environmentsDir, onlyFiles: false }),
  )
    .map((d) => d.replace(/\/$/, ''))
    .sort((a, b) => (a === 'production' ? -1 : b === 'production' ? 1 : a.localeCompare(b)))

  for (const env of envDirs) {
    const envDir = path.join(environmentsDir, env)
    const instances = await discoverInstances(envDir)
    if (!instances.some((i) => i.name === 'secret-relay')) continue
    const { outputs } = await applyEnvironment(projectRoot, envDir, 'secret-relay')
    const relayOutputs = outputs.get('secret-relay') as { deployUrl?: string } | undefined
    if (!relayOutputs?.deployUrl) {
      throw new Error(`secret-relay instance in ${env} did not emit a deployUrl output`)
    }
    return relayOutputs.deployUrl
  }

  throw new Error(
    'no Secret Relay found — run `zbc add secret-relay` to scaffold and deploy one, or pass --relay <url>',
  )
}

async function requestViaRelay(opts: {
  relayUrl: string
  keys: string[]
  env: string
  reason?: string
  timeoutMs: number
}): Promise<Record<string, string>> {
  const { publicKeyB64, privateKey } = await generateChannelKeypair()

  const created = await fetch(`${opts.relayUrl}/channels`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      keys: opts.keys,
      env: opts.env,
      reason: opts.reason,
      ttlSeconds: Math.ceil(opts.timeoutMs / 1000),
    }),
  })
  if (!created.ok) throw new Error(`relay refused to open a channel (${created.status})`)
  const { id } = (await created.json()) as { id: string }

  const channelUrl = `${opts.relayUrl}/channels/${id}#${publicKeyB64}`
  console.log(`Waiting for ${opts.keys.join(', ')} (${opts.env}) — open:`)
  console.log(`  ${channelUrl}`)
  console.log(`Pairing code: ${await pairingCode(publicKeyB64)} — confirm it matches the page.`)
  tryOpenBrowser(channelUrl)

  const deadline = Date.now() + opts.timeoutMs
  while (Date.now() < deadline) {
    const res = await fetch(`${opts.relayUrl}/channels/${id}/submission`)
    if (res.ok) {
      const payload = (await res.json()) as SubmissionPayload
      try {
        return JSON.parse(await decryptSubmission(privateKey, payload)) as Record<string, string>
      } catch {
        throw new Error(
          'submission failed to decrypt — possibly tampered or sent to the wrong channel; nothing was written',
        )
      }
    }
    await sleep(POLL_INTERVAL_MS)
  }
  throw new Error(`timed out — still missing: ${opts.keys.join(', ')}`)
}

const requestCommand = defineCommand({
  meta: {
    name: 'request',
    description:
      'Ask a human for secret values via the browser; writes them into the environment secrets.yaml',
  },
  args: {
    keys: {
      type: 'positional',
      description: 'Secret key names to request',
      required: true,
    },
    env: {
      type: 'string',
      description: 'Target environment (default: production)',
      default: 'production',
    },
    relay: {
      type: 'string',
      description: 'Secret Relay URL (default: resolved from the secret-relay instance)',
    },
    reason: {
      type: 'string',
      description: 'Shown to the human on the request page',
    },
    timeout: {
      type: 'string',
      description: 'Seconds to wait for the submission (default: 300)',
      default: '300',
    },
  },
  async run({ args }) {
    const keys = [
      ...new Set([args.keys, ...args._].filter((k): k is string => typeof k === 'string')),
    ]
    await collectSecrets({
      projectRoot: await findProjectRoot(),
      env: args.env,
      keys,
      relayUrl: args.relay,
      reason: args.reason,
      timeoutSeconds: Number(args.timeout),
    })
  },
})

/**
 * The Secret Request flow, programmatically: skip set keys, collect the rest
 * through the relay, write via sops. Used by `zbc secret request` and by
 * `zbc add`'s post-install secret collection.
 */
export async function collectSecrets(opts: {
  projectRoot: string
  env: string
  keys: string[]
  relayUrl?: string
  reason?: string
  timeoutSeconds?: number
}): Promise<void> {
  const envDir = path.join(opts.projectRoot, 'packages/infra/environments', opts.env)
  const existing = await loadSecrets(envDir)

  const missing: string[] = []
  for (const key of opts.keys) {
    if (key in existing) {
      console.log(`✓ ${key} already set in ${opts.env}/secrets.yaml — skipping`)
    } else {
      missing.push(key)
    }
  }
  if (missing.length === 0) return
  await assertWritable(opts.projectRoot, envDir, missing)

  const relayUrl = opts.relayUrl ?? (await resolveRelayUrl(opts.projectRoot))

  const submitted = await requestViaRelay({
    relayUrl,
    keys: missing,
    env: opts.env,
    reason: opts.reason,
    timeoutMs: (opts.timeoutSeconds ?? 300) * 1000,
  })

  const values: Record<string, string> = {}
  for (const key of missing) {
    const value = submitted[key]?.trim()
    if (!value) throw new Error(`submission is missing a value for ${key}`)
    values[key] = value
  }

  await writeSecrets(opts.projectRoot, envDir, values)
  for (const key of missing) {
    console.log(`✓ ${key} written to ${opts.env}/secrets.yaml`)
  }
}

interface SecretsManifest {
  secrets?: string[]
  modules?: string[]
}

async function readManifest(dir: string): Promise<SecretsManifest | undefined> {
  const file = Bun.file(path.join(dir, 'registry.json'))
  return (await file.exists()) ? ((await file.json()) as SecretsManifest) : undefined
}

/**
 * The secret keys the project's modules declare in their `registry.json`.
 *
 * `packages/infra/modules/` holds what the project chose: every module there
 * counts, as it always has. A subtree project keeps the built-ins in
 * `vendor/zbc/modules/` instead, all of them, asked for or not, so there the
 * ones that count are the modules the environment's instances are made from,
 * and the siblings those name in `modules`. That folder may also be absent
 * from a subtree project altogether (it holds only the project's own
 * modules), which used to end the command with an ENOENT from the scan.
 */
async function declaredSecretKeys(projectRoot: string, envDir: string): Promise<Set<string>> {
  const declared = new Set<string>()
  const ownDir = path.join(projectRoot, 'packages/infra/modules')
  if (fs.existsSync(ownDir)) {
    for (const file of new Bun.Glob('*/registry.json').scanSync({ cwd: ownDir })) {
      const manifest = await readManifest(path.join(ownDir, path.dirname(file)))
      for (const key of manifest?.secrets ?? []) declared.add(key)
    }
  }

  if (await isVendorMode(projectRoot)) {
    const vendorDir = path.join(projectRoot, VENDOR_PREFIX, 'modules')
    const pending = (await discoverInstances(envDir)).map((instance) => instance.moduleName)
    const seen = new Set<string>()
    while (pending.length > 0) {
      const name = pending.pop()!
      if (seen.has(name)) continue
      seen.add(name)
      const manifest = await readManifest(path.join(vendorDir, name))
      for (const key of manifest?.secrets ?? []) declared.add(key)
      pending.push(...(manifest?.modules ?? []))
    }
  }
  return declared
}

/**
 * One decrypted value on stdout, and nothing else on it.
 *
 * This is the shape a shell substitution needs — `TOKEN=$(zbc secret get
 * production TURSO_API_TOKEN)` — and it is what eight sites across two
 * consumers had each rebuilt as `sops -d … | grep`/`sed`, decrypting the whole
 * file to plaintext to read one key out of it. The engine already decrypts;
 * this is the missing way to ask it for one value.
 *
 * Absence and blankness are `ctx.secret`'s rules, not new ones: a module and a
 * script disagreeing about whether `KEY:` counts as set is exactly the drift
 * `resolveSecret` was centralized to end.
 */
const getCommand = defineCommand({
  meta: {
    name: 'get',
    description: 'Print one decrypted secret value (nothing else) on stdout',
  },
  args: {
    env: {
      type: 'positional',
      description: 'Environment to read (e.g., production, preview)',
      required: true,
    },
    key: {
      type: 'positional',
      description: 'Secret key to print',
      required: true,
    },
    'allow-blank': {
      type: 'boolean',
      description: 'Accept a key that is present but intentionally empty',
      default: false,
    },
  },
  async run({ args }) {
    refuseExtraArguments(
      args,
      2,
      (ignored) =>
        `zbc secret get prints one key: ${ignored} would be ignored. Nothing was printed.\n` +
        `Run it once per key, or give a command several: zbc secret exec ${args.env} --only A,B -- <command>`,
    )

    const projectRoot = await findProjectRoot()
    const config = await loadConfig(projectRoot)

    if (!config.environments.includes(args.env)) {
      console.error(
        `Unknown environment: "${args.env}". Available: ${config.environments.join(', ')}`,
      )
      process.exit(1)
    }

    const envDir = path.join(projectRoot, 'packages/infra/environments', args.env)
    const secrets = await loadSecrets(envDir)

    let value: string
    try {
      value = resolveSecret(secrets, args.key, { allowBlank: args['allow-blank'] })
    } catch (err) {
      // stdout stays empty on failure: a caller substituting this into a
      // command line must not receive an error message as the value.
      console.error((await readWording(envDir))((err as Error).message))
      process.exit(1)
    }

    // `write`, not `console.log`: the value is data, and nothing may be
    // appended to it but the newline a shell substitution strips.
    process.stdout.write(`${value}\n`)
  },
})

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Names under which a secret changes how the child starts, not only what it holds. */
const LOADER_NAMES = ['PATH', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'NODE_OPTIONS', 'BUN_OPTIONS']

/**
 * What a value must be to sit in an environment block. A NUL byte ends the
 * string at the operating system, so it cannot; an object or list is not one
 * value. The answer is a reason, never the value.
 */
function unusable(value: unknown): string | undefined {
  if (typeof value === 'number' || typeof value === 'boolean') return undefined
  if (typeof value !== 'string') return 'it is not a single text value'
  if (value.includes('\0'))
    return 'its value holds a NUL byte, which an environment variable cannot'
  return undefined
}

/**
 * The variables `exec` adds to the child's environment. Without `only`, every
 * key of the file that can be an environment variable and holds a value; with
 * it, exactly those keys, each under `resolveSecret`'s rules (a missing or
 * blank one is an error that names the key). `skipped` names what the first
 * left out and `loader` names the passed keys that change how the child
 * starts, so the caller can say so; a value is never part of a message.
 */
export function execEnvironment(
  secrets: Record<string, unknown>,
  only?: string[],
): { vars: Record<string, string>; skipped: string[]; loader: string[] } {
  const vars: Record<string, string> = {}
  const skipped: string[] = []
  if (only) {
    for (const key of only) {
      if (!ENV_NAME.test(key)) throw new Error(`"${key}" cannot be an environment variable name`)
      const raw = resolveSecret(secrets as Record<string, string>, key)
      const reason = unusable(raw)
      if (reason) throw new Error(`Secret "${key}" cannot be passed: ${reason}`)
      vars[key] = String(raw)
    }
  } else {
    for (const [key, value] of Object.entries(secrets)) {
      if (!ENV_NAME.test(key) || unusable(value) || String(value ?? '') === '') {
        skipped.push(key)
        continue
      }
      vars[key] = String(value)
    }
  }
  return { vars, skipped, loader: Object.keys(vars).filter((k) => LOADER_NAMES.includes(k)) }
}

/**
 * The words before `--`, read strictly: the environment, and `--only` in either
 * spelling (`--only A,B`, `--only=A,B`), any number of times. Anything else is
 * refused, because a flag zbc ignores here (a misspelled `--onyl`) would pass
 * every secret to the command. `--only` with no names is refused for the same
 * reason: an unset shell variable must not widen what the command gets.
 */
export function parseExecArgs(raw: string[]): { env: string; only?: string[] } {
  let env: string | undefined
  let only: string[] | undefined
  for (let i = 0; i < raw.length; i++) {
    const token = raw[i]!
    let value: string | undefined
    if (token === '--only') {
      const next = raw[i + 1]
      if (next === undefined || next.startsWith('-')) {
        throw new Error('--only needs the names of the secrets to pass')
      }
      value = next
      i++
    } else if (token.startsWith('--only=')) {
      value = token.slice('--only='.length)
    } else if (token.startsWith('-')) {
      throw new Error(
        `Unknown option "${token}". Options go before --, and the only one is --only.`,
      )
    } else if (env === undefined) {
      env = token
    } else {
      throw new Error(`Unexpected argument "${token}": the command goes after --`)
    }
    if (value !== undefined) {
      const names = value
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean)
      if (names.length === 0) throw new Error('--only needs the names of the secrets to pass')
      only = [...(only ?? []), ...names]
    }
  }
  if (env === undefined) throw new Error('Name the environment: zbc secret exec <env> -- <command>')
  return { env, only }
}

/**
 * Which signals sent to zbc go on to the child. SIGTERM and SIGHUP always;
 * SIGINT only with no terminal attached, because at a terminal Ctrl-C reaches
 * the child's process group itself and a second one would cut short its clean
 * shutdown. zbc handles SIGINT either way, so it stays to collect the child's
 * exit code rather than ending at once.
 */
export function forwardedSignals(stdinIsTerminal: boolean): NodeJS.Signals[] {
  return stdinIsTerminal ? ['SIGTERM', 'SIGHUP'] : ['SIGTERM', 'SIGHUP', 'SIGINT']
}

/**
 * Run a command with an environment's decrypted secrets in its environment.
 *
 * The values go from the decrypted file to the child's environment block and
 * nowhere else: not to a file, not to this process's argv, stdout, stderr or an
 * error message (the ones here name keys, never values). The command is run as
 * given, not through a shell; `-- sh -c '...'` is how to use one. Its exit code
 * is this command's; a child ended by a signal exits 128 plus the signal's
 * number, as a shell reports it. SIGTERM and SIGHUP sent here are forwarded to
 * the child, and so is SIGINT unless a terminal is attached (`forwardedSignals`);
 * at a terminal zbc still waits for the child's own exit code.
 *
 * Opening an encrypted `secrets.yaml` follows the other secret commands: a key
 * named in `SOPS_AGE_KEY`, `SOPS_AGE_KEY_FILE` or `SOPS_AGE_KEY_CMD`, then the
 * default `keys.txt`, then (in a project with a Key Broker) a sign-in that may
 * wait for a browser. An unattended run names its key.
 */
const execCommand = defineCommand({
  meta: {
    name: 'exec',
    description:
      "Run a command with an environment's decrypted secrets in its environment: zbc secret exec <env> [--only A,B] -- <command>",
  },
  args: {
    env: {
      type: 'positional',
      description: 'Environment to read (e.g., production, preview)',
      required: true,
    },
    only: {
      type: 'string',
      description: 'Comma-separated secret names to pass; every other secret stays out',
    },
  },
  async run({ rawArgs }) {
    const command = passthrough()
    if (command.length === 0) {
      console.error('usage: zbc secret exec <env> [--only NAME,NAME] -- <command> [args...]')
      process.exit(1)
    }

    let parsed: { env: string; only?: string[] }
    try {
      parsed = parseExecArgs(rawArgs)
    } catch (err) {
      console.error((err as Error).message)
      process.exit(1)
    }
    const args = { env: parsed.env }
    const only = parsed.only

    const projectRoot = await findProjectRoot()
    const config = await loadConfig(projectRoot)
    if (!config.environments.includes(args.env)) {
      console.error(
        `Unknown environment: "${args.env}". Available: ${config.environments.join(', ')}`,
      )
      process.exit(1)
    }

    const envDir = path.join(projectRoot, 'packages/infra/environments', args.env)
    const secrets = await loadSecrets(envDir)
    let vars: Record<string, string>
    try {
      const built = execEnvironment(secrets, only)
      vars = built.vars
      if (built.skipped.length > 0) {
        console.error(`zbc: not passed (not a usable variable): ${built.skipped.join(', ')}`)
      }
      if (built.loader.length > 0) {
        console.error(
          `zbc: passing ${built.loader.join(', ')}, which changes how the command starts, not only what it holds`,
        )
      }
    } catch (err) {
      console.error((await readWording(envDir))((err as Error).message))
      process.exit(1)
    }

    // The handlers go in before the child exists: a signal that lands between
    // the spawn and a later `process.on` would take zbc down with the default
    // action and leave the child running on its own. One that arrives before
    // there is a child to send it to is sent as soon as there is.
    let child: ReturnType<typeof Bun.spawn> | undefined
    const early: NodeJS.Signals[] = []
    const forwarded = forwardedSignals(Boolean(process.stdin.isTTY))
    for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const) {
      process.on(signal, () => {
        if (!forwarded.includes(signal)) return
        if (child) child.kill(signal)
        else early.push(signal)
      })
    }

    try {
      child = Bun.spawn(command, {
        env: { ...process.env, ...vars },
        stdin: 'inherit',
        stdout: 'inherit',
        stderr: 'inherit',
      })
    } catch {
      // The runtime's own message is not used: only argv[0] is ours to name.
      console.error(`zbc: could not run "${command[0]}" (not found or not executable)`)
      process.exit(127)
    }
    for (const signal of early) child.kill(signal)

    const code = await child.exited
    if (child.signalCode) {
      const number = os.constants.signals[child.signalCode as NodeJS.Signals] ?? 0
      process.exit(128 + number)
    }
    process.exit(code)
  },
})

/**
 * Any sops file, decrypted to stdout, in or out of a zbc project. The path is
 * the argument, so nothing here looks for a project: the broker is the
 * `--broker` URL, else the nearest `zbc.config.ts`'s, else the default
 * (`openSopsFile`). Only what was asked for goes to stdout; the note that the
 * broker is being asked goes to stderr.
 */
const openCommand = defineCommand({
  meta: {
    name: 'open',
    description:
      'Print any sops file (or one value of it) decrypted, through the Key Broker when no local age key opens it',
  },
  args: {
    file: {
      type: 'positional',
      description: 'The sops-encrypted YAML or JSON file',
      required: true,
    },
    extract: {
      type: 'string',
      description: 'Print only the value at this path: sops syntax (\'["db"]["pass"]\') or db.pass',
    },
    broker: {
      type: 'string',
      description: "Key Broker URL (default: the nearest zbc.config.ts keyBroker, else Zabaca's)",
    },
  },
  async run({ args }) {
    refuseExtraArguments(
      args,
      1,
      (ignored) =>
        `zbc secret open prints one file: ${ignored} would be ignored. Nothing was printed.\n` +
        'Run it once per file.',
    )

    let output: string
    try {
      const { document } = await openSopsFile(args.file, { broker: args.broker })
      const asJson = args.file.toLowerCase().endsWith('.json')
      const render = (value: unknown): string =>
        asJson ? `${JSON.stringify(value, null, 2)}\n` : stringifyYaml(value)
      if (args.extract === undefined) {
        output = render(document)
      } else {
        const value = valueAt(document, parseDocumentPath(args.extract))
        output = typeof value === 'object' && value !== null ? render(value) : `${value}\n`
      }
    } catch (err) {
      // stdout stays empty on failure, as in `secret get`.
      console.error((err as Error).message)
      process.exit(1)
    }
    process.stdout.write(output)
  },
})

const listCommand = defineCommand({
  meta: {
    name: 'list',
    description: 'Show which registry-declared secrets are set vs missing (names only, no values)',
  },
  args: {
    env: {
      type: 'string',
      description: 'Target environment (default: production)',
      default: 'production',
    },
  },
  async run({ args }) {
    refuseExtraArguments(
      args,
      0,
      (ignored, extra) =>
        `zbc secret list takes the environment as a flag: ${ignored} would be ignored. Nothing was listed.\n` +
        `zbc secret list --env ${extra[0]}`,
    )

    const projectRoot = await findProjectRoot()
    const envDir = path.join(projectRoot, 'packages/infra/environments', args.env)
    const existing = await loadSecrets(envDir)
    const declared = await declaredSecretKeys(projectRoot, envDir)

    const keys = [...new Set([...declared, ...Object.keys(existing)])].sort()
    for (const key of keys) {
      const status = key in existing ? 'set' : 'missing'
      const note = declared.has(key) ? '' : '  (not declared by any module)'
      console.log(`${key.padEnd(32)} ${status}${note}`)
    }
  },
})

const editCommand = defineCommand({
  meta: {
    name: 'edit',
    description: 'Edit an environment secrets.yaml in the browser (sops decrypts/re-encrypts)',
  },
  args: {
    env: {
      type: 'positional',
      description: 'Target environment (default: production)',
      required: false,
    },
    relay: {
      type: 'string',
      description: 'Secret Relay URL (default: resolved from the secret-relay instance)',
    },
    timeout: {
      type: 'string',
      description: 'Seconds to wait for the browser save (default: 600)',
      default: '600',
    },
  },
  async run({ args }) {
    refuseExtraArguments(
      args,
      1,
      (ignored) =>
        `zbc secret edit takes one environment: ${ignored} would be ignored. Nothing was opened.\n` +
        'Edit one per command: zbc secret edit <env>',
    )

    const env = args.env ?? 'production'
    const projectRoot = await findProjectRoot()
    const secretsPath = path.join(projectRoot, 'packages/infra/environments', env, 'secrets.yaml')
    if (!(await Bun.file(secretsPath).exists())) {
      throw new Error(`${env}/secrets.yaml does not exist — nothing to edit`)
    }
    const relayUrl = args.relay ?? (await resolveRelayUrl(projectRoot))

    // With a Key Broker there is no private key here for sops to open the file
    // with, so the CLI does both halves itself: read through the broker, edit
    // in the browser, and encrypt the result whole (which needs only the
    // recipients). The plaintext is in this process and never on disk.
    const envDir = path.dirname(secretsPath)
    if (await activeBroker(envDir)) {
      const { stringify, parseDocument } = await import('yaml')
      const edited = await editInBrowser({
        relayUrl,
        env,
        plaintext: stringify(await secretsToEdit(projectRoot, envDir)),
        timeoutMs: Number(args.timeout) * 1000,
      })
      // A parser's message quotes what it was reading, which here is secrets.
      const document = parseDocument(edited, { intAsBigInt: true })
      if (document.errors.length > 0) {
        throw new Error('the edited document is not valid YAML: secrets.yaml unchanged')
      }
      const parsed: unknown = document.toJS()
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('the edited document is not a YAML mapping: secrets.yaml unchanged')
      }
      await encryptToFile(projectRoot, secretsPath, document)
      console.log(`✓ ${env}/secrets.yaml updated`)
      return
    }

    // sops decrypts to a temp file and invokes us back as the "editor"
    // (`secret _editor`), which ships the plaintext to the browser through the
    // relay and writes the edited result; sops then re-encrypts.
    const editor = `${process.execPath} ${process.argv[1]} secret _editor`
    const code = await editInPlace(projectRoot, secretsPath, async (sopsArgs, sopsEnv) => {
      const proc = Bun.spawn(['sops', ...sopsArgs], {
        cwd: projectRoot,
        stdio: ['inherit', 'inherit', 'inherit'],
        env: {
          ...sopsEnv,
          // The browser is the editor here, not the person's own. sops 3.9.0
          // reads EDITOR and not SOPS_EDITOR.
          EDITOR: editor,
          SOPS_EDITOR: editor,
          ZBC_RELAY_URL: relayUrl,
          ZBC_EDIT_ENV: env,
          ZBC_EDIT_TIMEOUT: args.timeout,
        },
      })
      return proc.exited
    })
    if (code !== 0) throw new Error(`sops exited with code ${code}, secrets.yaml unchanged`)
    console.log(`✓ ${env}/secrets.yaml updated`)
  },
})

/**
 * One browser edit of a document through the relay: the plaintext goes up
 * encrypted to a key only the URL fragment carries, and the saved text comes
 * back the same way.
 */
async function editInBrowser(opts: {
  relayUrl: string
  env: string | undefined
  plaintext: string
  timeoutMs: number
}): Promise<string> {
  const { relayUrl, timeoutMs } = opts
  const documentKey = await generateDocumentKey()
  const created = await fetch(`${relayUrl}/channels`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      mode: 'editor',
      env: opts.env,
      document: await encryptWithDocumentKey(documentKey, opts.plaintext),
      ttlSeconds: Math.ceil(timeoutMs / 1000),
    }),
  })
  if (!created.ok) throw new Error(`relay refused to open a channel (${created.status})`)
  const { id } = (await created.json()) as { id: string }

  const channelUrl = `${relayUrl}/channels/${id}#${documentKey}`
  console.log(`Editing ${opts.env}/secrets.yaml — open:`)
  console.log(`  ${channelUrl}`)
  console.log(`Pairing code: ${await pairingCode(documentKey)} — confirm it matches the page.`)
  tryOpenBrowser(channelUrl)

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await fetch(`${relayUrl}/channels/${id}/submission`)
    if (res.ok) {
      const { document } = (await res.json()) as { document: EncryptedDocument }
      try {
        return await decryptWithDocumentKey(documentKey, document)
      } catch {
        throw new Error('edited document failed to decrypt — nothing was written')
      }
    }
    await sleep(POLL_INTERVAL_MS)
  }
  throw new Error('timed out waiting for the browser save — secrets.yaml unchanged')
}

/** Invoked BY sops as $SOPS_EDITOR with the decrypted temp file. Hidden. */
const editorCommand = defineCommand({
  meta: { name: '_editor', description: 'internal: browser editor invoked by sops' },
  args: {
    file: { type: 'positional', description: 'Decrypted temp file from sops', required: true },
  },
  async run({ args }) {
    const relayUrl = process.env.ZBC_RELAY_URL
    if (!relayUrl) throw new Error('_editor must be invoked via `zbc secret edit`')
    const edited = await editInBrowser({
      relayUrl,
      env: process.env.ZBC_EDIT_ENV,
      plaintext: await Bun.file(args.file).text(),
      timeoutMs: Number(process.env.ZBC_EDIT_TIMEOUT ?? '600') * 1000,
    })
    await Bun.write(args.file, edited)
  },
})

/**
 * The project's Key Broker, asked as the person at this machine: which keys
 * it holds (their public halves go in .sops.yaml), a new one, and who has
 * opened what.
 */
const brokerCommand = defineCommand({
  meta: {
    name: 'broker',
    description:
      "The Key Broker's keys, log and history: keys, create-key <name>, log, bookmark, restore",
  },
  args: {
    action: {
      type: 'positional',
      description: 'keys | create-key | log | bookmark | restore',
      required: true,
    },
    name: {
      type: 'positional',
      description: 'create-key: the name of the key to create',
      required: false,
    },
    limit: {
      type: 'string',
      description: 'log: how many entries, newest first (default: 50)',
      default: '50',
    },
    to: {
      type: 'string',
      description:
        'restore: a past time (ISO 8601). The broker goes back to the nearest point its history marks, which can be earlier',
    },
    bookmark: {
      type: 'string',
      description:
        'restore: an exact point, as `bookmark`, the log or an earlier restore printed it',
    },
    yes: {
      type: 'boolean',
      description: 'restore: required. Every key and log line newer than the target is removed',
      default: false,
    },
  },
  async run({ args }) {
    // Only `create-key` has a use for a name.
    refuseExtraArguments(
      args,
      args.action === 'create-key' ? 2 : 1,
      (ignored) =>
        `zbc secret broker ${args.action}: ${ignored} would be ignored. Nothing was done.\n` +
        (args.action === 'create-key'
          ? 'Create one key per command: zbc secret broker create-key <name>'
          : 'Its settings are flags: --limit for log, --to or --bookmark for restore.'),
    )

    const projectRoot = await findProjectRoot()
    const broker = await brokerFor(projectRoot)
    if (!broker) {
      throw new Error(
        'no key broker: set `keyBroker: { url }` in zbc.config.ts (see `zbc add key-broker`)',
      )
    }

    if (args.action === 'keys') {
      const { keys } = (await brokerFetch(broker, '/keys')) as {
        keys: Array<{ name: string; recipient: string }>
      }
      if (keys.length === 0) console.error('no keys yet: `zbc secret broker create-key <name>`')
      for (const key of keys) console.log(`${key.name.padEnd(20)} ${key.recipient}`)
      return
    }

    if (args.action === 'create-key') {
      if (!args.name) throw new Error('usage: zbc secret broker create-key <name>')
      const key = (await brokerFetch(broker, '/keys', {
        method: 'POST',
        body: { name: args.name },
      })) as { name: string; recipient: string }
      console.error(
        `created "${key.name}". Add its recipient to .sops.yaml, then \`sops updatekeys\` each secrets.yaml with a key that can still open it:`,
      )
      console.log(key.recipient)
      return
    }

    if (args.action === 'log') {
      const { entries } = (await brokerFetch(broker, `/log?limit=${Number(args.limit) || 50}`)) as {
        entries: Array<{
          at: string
          who: string
          action: string
          key?: string
          detail?: string
          bookmark?: string
        }>
      }
      for (const e of entries) {
        console.log(
          [
            e.at,
            e.action.padEnd(10),
            (e.key ?? '-').padEnd(24),
            e.who,
            e.detail ?? (e.bookmark ? `bookmark ${e.bookmark}` : ''),
          ]
            .join('  ')
            .trimEnd(),
        )
      }
      return
    }

    if (args.action === 'bookmark') {
      const { bookmark } = (await brokerFetch(broker, '/bookmark')) as { bookmark: string }
      console.log(bookmark)
      return
    }

    if (args.action === 'restore') {
      if (Boolean(args.to) === Boolean(args.bookmark)) {
        throw new Error(
          'usage: zbc secret broker restore --bookmark <bookmark> | --to <time> --yes (one of the two)',
        )
      }
      if (!args.yes) {
        throw new Error(
          "a restore takes the broker's whole storage back: every key created and every log line " +
            'written since the target is removed, for every project that uses this broker. ' +
            'Pass --yes to do it. It prints a bookmark that undoes it.',
        )
      }
      const done = (await brokerFetch(broker, '/restore', {
        method: 'POST',
        body: args.bookmark ? { bookmark: args.bookmark } : { at: args.to },
      })) as { restored: string; undo: string; warnings?: string[] }
      for (const warning of done.warnings ?? []) console.error(`warning: ${warning}`)
      // The undo bookmark is printed before anything else is asked of the
      // broker: a failed read of the keys must not be what loses it.
      console.error('To undo: zbc secret broker restore --yes --bookmark <the line below>')
      console.log(done.undo)
      console.error(`restored to ${done.restored}. The keys held now:`)
      const { keys } = (await brokerFetch(broker, '/keys')) as {
        keys: Array<{ name: string; recipient: string }>
      }
      for (const key of keys) console.error(`  ${key.name.padEnd(20)} ${key.recipient}`)
      return
    }

    throw new Error(`unknown action "${args.action}": keys, create-key, log, bookmark or restore`)
  },
})

export const secretCommand = defineCommand({
  meta: {
    name: 'secret',
    description: 'Manage environment secrets (request, get, exec, open, list, edit, broker)',
  },
  subCommands: {
    request: requestCommand,
    get: getCommand,
    exec: execCommand,
    open: openCommand,
    list: listCommand,
    edit: editCommand,
    broker: brokerCommand,
    _editor: editorCommand,
  },
})
