// What `zbc plan` holds while the project's code runs (ADR-0029): requests read
// and nothing else, no process starts but git for a few named reads (the merged
// check's, and a file's own, `git-reads.ts`), no file is written, nothing ends
// the run.
//
// The wrappers go onto the builtins once and pass everything through until a
// hold is taken. They have to be there BEFORE anything imports the builtin:
// Bun copies a builtin's named exports at its first import, and every later
// `import { spawnSync }` gets the copy. So `src/index.ts` installs them ahead
// of the rest of the CLI, and this file imports neither `fs` nor
// `child_process` itself.
//
// This guards against a module's mistake, not against code written to get round
// it. Known to stay open: `Bun.fetch` and `Bun.WebView` (read-only properties of
// Bun), `@vercel/fetch` (Bun answers it with `Bun.fetch`), native code
// (`bun:ffi`, a native addon), and a re-bound native.

import { createRequire } from 'node:module'
import { promisify } from 'node:util'
import * as path from 'node:path'
import {
  ALLOWED_READS,
  commandLineArgs,
  gitRead,
  gitSearchPath,
  QUIET_GIT,
  quietGitEnv,
  unsureGitVariable,
} from './git-reads'

const require = createRequire(import.meta.url)

/** How many holds are out. Everything passes through at 0. */
let held = 0
let installed = false
/** Where refusals are recorded, for whoever is asking about one instance. */
let record: string[] | undefined

/** The only methods `fetch` and `http.request` send under a hold. */
const READING = new Set(['GET', 'HEAD'])

// The one read a provider spells as a POST: D1 takes SQL in a body. Matched
// whole, the address and every byte of the body, so nothing else rides on it.
const D1_QUERY =
  /^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/[\w-]+\/d1\/database\/[\w-]+\/query$/
const D1_LEDGER = JSON.stringify({ sql: 'SELECT name FROM d1_migrations ORDER BY id' })

function isLedgerRead(method: string, input: unknown, init: RequestInit | undefined): boolean {
  return (
    method === 'POST' &&
    !(input instanceof Request) &&
    D1_QUERY.test(String(input)) &&
    init?.body === D1_LEDGER
  )
}

export class WriteRefused extends Error {
  constructor(what: string, more = '') {
    super(`zbc plan writes nothing: ${what} was refused${more}`)
    this.name = 'WriteRefused'
  }
}

/** Said with a refused start: how to have what it was for and a plan too. */
const HOW_TO_START =
  `. While a file loads, plan starts only ${ALLOWED_READS}, written as ` +
  "execFileSync('git', ['rev-parse', 'HEAD']) or as one plain command, with no shell, no GIT_ " +
  "variable that can change the answer and the system's own git. Anything else belongs where " +
  "only an apply runs it: a build command, or the module's apply"

function refuse(what: string): never {
  record?.push(what)
  throw new WriteRefused(what, what.startsWith('starting a process') ? HOW_TO_START : '')
}

type AnyFunction = (...args: any[]) => any

/** `original`, refusing under a hold unless `reads` says the call only reads. */
function guarded(
  original: AnyFunction,
  label: string,
  reads?: (args: unknown[]) => boolean,
): AnyFunction {
  const check = (args: unknown[]) => {
    if (held > 0 && !reads?.(args)) refuse(label)
  }
  return new Proxy(original, {
    apply(target, thisArg, args) {
      check(args)
      return Reflect.apply(target, thisArg, args)
    },
    construct(target, args, newTarget) {
      check(args)
      return Reflect.construct(target, args, newTarget)
    },
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver)
      // `promisify(exec)` calls a function of its own, not the one wrapped.
      return property === promisify.custom && typeof value === 'function'
        ? guarded(value as AnyFunction, label, reads)
        : value
    },
  })
}

function wrap(
  holder: any,
  name: string,
  label: string,
  reads?: (args: unknown[]) => boolean,
): void {
  if (typeof holder?.[name] !== 'function') return
  holder[name] = guarded(holder[name], label, reads)
}

/** A client with no use in a plan: calling it, making it, or calling a method of it. */
function sealed(holder: any, name: string, label: string): void {
  const original = holder?.[name]
  if (original === null || (typeof original !== 'function' && typeof original !== 'object')) return
  holder[name] = new Proxy(original, {
    apply(target, thisArg, args) {
      if (held > 0) refuse(label)
      return Reflect.apply(target as AnyFunction, thisArg, args)
    },
    construct(target, args, newTarget) {
      if (held > 0) refuse(label)
      return Reflect.construct(target as AnyFunction, args, newTarget)
    },
    get(target, property) {
      const value = Reflect.get(target, property)
      // Only named methods: `instanceof` looks one up by symbol.
      return typeof property === 'string' && typeof value === 'function'
        ? guarded(value.bind(target), label)
        : value
    },
  })
}

/** The methods of `$` that answer `$` itself. */
const SHELL_CHAINS = new Set<PropertyKey>(['cwd', 'env', 'nothrow', 'throws'])

/**
 * `Bun.$` is stood in for whole: `$.Shell` cannot be replaced on it, and it
 * makes a shell of its own. A method that answers `$` answers the stand-in, and
 * the error and promise classes are handed out as they are.
 */
function guardShell(bun: any): void {
  const shell = bun.$
  const label = 'starting a process (Bun.$)'
  const stand: any = new Proxy(() => {}, {
    apply(_target, thisArg, args) {
      if (held > 0) refuse(label)
      return Reflect.apply(shell, thisArg, args)
    },
    get(_target, property) {
      const value = Reflect.get(shell, property)
      if (property === 'Shell') return guarded(value, label)
      if (!SHELL_CHAINS.has(property)) return value
      return (...args: unknown[]) => {
        Reflect.apply(value, shell, args)
        return stand
      }
    },
    set: (_target, property, value) => Reflect.set(shell, property, value),
  })
  bun.$ = stand
}

/** What a handle can change on a file opened only to be read, among the rest. */
const HANDLE_WRITES = [
  'appendFile',
  'chmod',
  'chown',
  'createWriteStream',
  'truncate',
  'utimes',
  'write',
  'writeFile',
  'writev',
]

/** `fs/promises.open`, with every handle it gives guarded. */
function guardHandles(promises: any): void {
  const open = promises.open
  promises.open = new Proxy(open, {
    apply(target, thisArg, args) {
      return (Reflect.apply(target, thisArg, args) as Promise<any>).then((handle) => {
        for (const name of HANDLE_WRITES) {
          if (typeof handle[name] !== 'function') continue
          Object.defineProperty(handle, name, {
            value: guarded(handle[name].bind(handle), `writing a file (FileHandle.${name})`),
            configurable: true,
            writable: true,
          })
        }
        return handle
      })
    },
  })
}

const methodNamed = (each: unknown) => (each as { method?: string } | null | undefined)?.method

/** A `fetch` of another package's making: what `init` says outranks the request. */
const readsByFetch = ([input, init]: unknown[]) =>
  READING.has(String(methodNamed(init) ?? methodNamed(input) ?? 'GET').toUpperCase())

/**
 * Bun answers these packages itself, over an installed one too, with requests
 * and sockets that neither `fetch` nor `http` sees. Its aliases for them
 * (`next/dist/compiled/*`, `ws/lib/websocket`) are the same modules.
 *
 * The whole of its list, read from 1.3.14: these two and `ws` here, `undici`
 * in `installReadOnly`; `@vercel/fetch` can't be held; `utf-8-validate` and
 * `abort-controller` reach no network.
 */
function guardBunPackages(): void {
  for (const name of ['node-fetch', 'isomorphic-fetch']) {
    const original = require(name)
    const stand = guarded(original, `sending a request that writes (${name})`, readsByFetch)
    // An `import` takes these two properties; a `require`, the cache's entry.
    original.default = stand
    original.fetch = stand
    require.cache[name] = { id: name, filename: name, loaded: true, exports: stand } as any
  }
  // `ws`'s default export is the class itself, which can't be stood in for. Its
  // constructors start with `super()`, which calls whatever their prototype is.
  const ws = require('ws')
  for (const made of [ws, ws.WebSocketServer]) {
    Object.setPrototypeOf(made, guarded(Object.getPrototypeOf(made), 'opening a socket (ws)'))
  }
}

const COMMIT = /^[0-9a-f]{40,64}$/

/**
 * The reads `requireMerged` asks git for, each by its whole argument list: what
 * an apply runs before it migrates, its `fetch` left out. Change them together
 * with `templates/infra/src/merged.ts`.
 */
const GIT_READS: Record<string, (rest: string[]) => boolean> = {
  'rev-parse': (rest) => rest.length === 1 && rest[0] === '--show-toplevel',
  remote: (rest) => rest.length === 0,
  // A remote by name: a `:` would make it an address, and `ext::` one that runs.
  'ls-remote': ([flag, remote, ref, ...more]) =>
    flag === '--symref' &&
    /^[^-:][^:]*$/.test(remote ?? '') &&
    (ref === 'HEAD' || (ref ?? '').startsWith('refs/heads/')) &&
    more.length === 0,
  'cat-file': ([flag, object, ...more]) =>
    flag === '-e' && COMMIT.test((object ?? '').replace(/\^\{commit\}$/, '')) && more.length === 0,
  'ls-tree': ([recurse, zero, commit, dashes, ...paths]) =>
    recurse === '-r' &&
    zero === '-z' &&
    COMMIT.test(commit ?? '') &&
    (dashes === undefined || (dashes === '--' && paths.length === 1)),
  // Without `-w`, so the object is named and not stored.
  'hash-object': ([dashes, ...paths]) => dashes === '--' && paths.length > 0,
}

/** `spawnSync('git', ...)` of one of those, with no shell to read it again. */
function isGitRead([file, args, options]: unknown[]): boolean {
  if (file !== 'git' || !Array.isArray(args)) return false
  if ((options as { shell?: unknown } | undefined)?.shell) return false
  const [flag, setting, verb, ...rest] = args.map(String)
  if (flag !== '-c' || setting !== 'core.fsmonitor=false') return false
  return verb !== undefined && Object.hasOwn(GIT_READS, verb) && GIT_READS[verb]!(rest)
}

/** Set while git runs: Node's synchronous calls start it through `Bun.spawnSync`. */
let gitReading = false

function asGit<T>(body: () => T): T {
  const before = gitReading
  gitReading = true
  try {
    return body()
  } finally {
    gitReading = before
  }
}

/** Kept from before the wrappers: what `git` is started with under a hold. */
let spawnDirectly: AnyFunction

/** The environment and the project, as they were before any of its code ran. */
let own: { env: Record<string, string | undefined>; project: string }

/** The folder that holds `zbc.config.ts`, or the one the CLI was run in. */
function projectFolder(from: string): string {
  const { existsSync } = require('node:fs')
  for (let folder = from; ; folder = path.dirname(folder)) {
    if (existsSync(path.join(folder, 'zbc.config.ts'))) return folder
    if (path.dirname(folder) === folder) return from
  }
}

type Ask = (args: string[], input?: string) => { status: number | null; stdout: unknown }

const asking =
  (cwd: unknown, env: unknown): Ask =>
  (args, input) =>
    asGit(() =>
      spawnDirectly('git', [...QUIET_GIT, ...args], {
        cwd,
        env,
        maxBuffer: 256 * 1024 * 1024,
        ...(input === undefined ? {} : { input }),
      }),
    )

/**
 * Why comparing the working tree would start a program, when it would. Git runs
 * a file's clean filter to compare it, and looks into each submodule under that
 * submodule's own settings. Null where there is no checkout to compare.
 */
function comparingStarts(ask: Ask): string | null | undefined {
  const staged = ask(['ls-files', '--stage', '-z', '--', ':/'])
  if (staged.status !== 0) return null
  const entries = String(staged.stdout).split('\0').filter(Boolean)
  if (entries.some((entry) => entry.startsWith('160000 '))) return 'git in a submodule'
  const configured = ask([
    'config',
    '--name-only',
    '--get-regexp',
    '^filter\\..*\\.(clean|process)$',
  ])
  // 1 is git's word for none configured.
  if (configured.status === 1) return
  const names = new Set(
    String(configured.stdout)
      .split('\n')
      .map((key) => key.slice('filter.'.length, key.lastIndexOf('.'))),
  )
  const paths = entries.map((entry) => entry.slice(entry.indexOf('\t') + 1))
  const asked = ask(['check-attr', '--stdin', '-z', 'filter'], `${paths.join('\0')}\0`)
  if (configured.status !== 0 || asked.status !== 0) return 'a filter that could not be ruled out'
  // Each answer is three fields: the path, `filter`, and its value.
  const used = String(asked.stdout)
    .split('\0')
    .find((value, at) => at % 3 === 2 && names.has(value))
  return used === undefined ? undefined : `the "${used}" filter`
}

/**
 * A file's own read as it is run, or a refusal: where it is not one, or where
 * plan's answer might not be an apply's.
 */
function quietRead(label: string, args: string[], cwd: unknown, env: unknown) {
  const read = gitRead(args) ?? refuse(label)
  const asked = (env ?? process.env) as Record<string, string | undefined>
  const unsure = unsureGitVariable(asked, own.env)
  if (unsure) refuse(`${label}: ${unsure} is set and may change what git answers, so it`)
  const search = gitSearchPath(own.env.PATH ?? '', own.project)
  const where = String(cwd ?? process.cwd())
  const found = (on: string) => Bun.which('git', { PATH: on, cwd: where })
  // An apply runs whichever is first on the file's PATH.
  if (found(asked.PATH ?? '') !== found(search)) {
    refuse(`${label}: another git is first on the PATH it was given, so it`)
  }
  const quiet = quietGitEnv(asked, search)
  const ask = asking(cwd, quiet)
  const starts = read.worktree ? comparingStarts(ask) : undefined
  if (starts) refuse(`${label}: comparing the working tree would run ${starts}, so it`)
  const run = [...QUIET_GIT, ...args]
  return {
    args: run,
    env: quiet,
    ran: ['git', ...run].join(' '),
    /**
     * After a read that failed. A partial clone lacks objects an apply would
     * fetch, so there the failure may be the plan's own.
     */
    failed() {
      const partial = ask([
        'config',
        '--get-regexp',
        '^(remote\\..*\\.(promisor|partialclonefilter)|extensions\\.partialclone)$',
      ])
      if (partial.status === 0) {
        refuse(`${label}: it failed in a partial clone, where an apply can fetch, so it`)
      }
    },
  }
}

/** Where an apply's `stdio` leaves an output: it comes back only when piped. */
const piped = (output: unknown) =>
  output === undefined || output === null || output === 'pipe' || output === 'overlapped'

/**
 * A `stdio` that gives back what the file's own would: nothing for an output it
 * sends elsewhere. Git's words go nowhere rather than past the redaction.
 */
function sameStdio(stdio: unknown) {
  if (stdio === undefined || stdio === null) return undefined
  const [, out, err] = Array.isArray(stdio) ? stdio : [stdio, stdio, stdio]
  return ['ignore', piped(out) ? 'pipe' : 'ignore', piped(err) ? 'pipe' : 'ignore']
}

/**
 * A read that failed throws what it would in an apply: said as the file wrote
 * it, without what the plan put ahead of the verb.
 */
function asWritten<T>(
  read: { ran: string; failed(): void },
  written: string,
  args: string[] | undefined,
  run: () => T,
): T {
  try {
    return run()
  } catch (error) {
    read.failed()
    const thrown = error as Record<string, unknown>
    for (const key of ['message', 'stack', 'cmd']) {
      if (typeof thrown[key] === 'string') thrown[key] = thrown[key].replace(read.ran, written)
    }
    if (args && Array.isArray(thrown.spawnargs)) thrown.spawnargs = args
    throw thrown
  }
}

const given = (options: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined))

/**
 * Node's options for one, keeping only where it runs and how the answer comes
 * back: no shell, and nothing printed past the plan's redaction.
 */
function nodeOptions(options: any, env: unknown) {
  const { cwd, encoding, timeout, maxBuffer, stdio } = options ?? {}
  return given({ cwd, encoding, timeout, maxBuffer, env, stdio: sameStdio(stdio) })
}

/** `spawnSync`, `execFileSync` and `execSync`: under a hold, git's reads alone. */
function guardGitStarts(childProcess: any): void {
  const under = (name: string, run: (original: AnyFunction, args: any[]) => unknown) => {
    childProcess[name] = new Proxy(childProcess[name], {
      apply(target, thisArg, args) {
        if (held === 0 || gitReading) return Reflect.apply(target, thisArg, args)
        return run(target, args)
      },
    })
  }
  spawnDirectly = childProcess.spawnSync

  under('spawnSync', (original, call) => {
    const label = 'starting a process (child_process.spawnSync)'
    const [file, args, options] = call
    if (isGitRead(call)) return asGit(() => original(...call))
    if (file !== 'git' || !Array.isArray(args) || options?.shell) refuse(label)
    const read = quietRead(label, args.map(String), options?.cwd, options?.env)
    const result: any = asGit(() => original('git', read.args, nodeOptions(options, read.env)))
    if (result.status !== 0) read.failed()
    return result
  })
  under('execFileSync', (original, [file, args, options]) => {
    const label = 'starting a process (child_process.execFileSync)'
    if (file !== 'git' || !Array.isArray(args) || options?.shell) refuse(label)
    const read = quietRead(label, args.map(String), options?.cwd, options?.env)
    return asWritten(read, ['git', ...args].join(' '), args, () =>
      asGit(() => original('git', read.args, nodeOptions(options, read.env))),
    )
  })
  const execFileSync = childProcess.execFileSync
  under('execSync', (_original, [command, options]) => {
    const label = 'starting a process (child_process.execSync)'
    // Read into arguments and run with no shell at all.
    const args = commandLineArgs(String(command)) ?? refuse(label)
    const read = quietRead(label, args, options?.cwd, options?.env)
    return asWritten(read, String(command), undefined, () => {
      try {
        return asGit(() => execFileSync('git', read.args, nodeOptions(options, read.env)))
      } catch (error) {
        if ((error as { code?: string }).code !== 'ENOENT') throw error
        // An apply runs the line through a shell, which answers 127.
        throw Object.assign(new Error(`Command failed: ${command}\ngit: command not found\n`), {
          status: 127,
        })
      }
    })
  })
}

/** `Bun.spawnSync`, in either of its forms. */
function guardBunSpawnSync(bun: any): void {
  bun.spawnSync = new Proxy(bun.spawnSync, {
    apply(target, thisArg, call) {
      if (held === 0 || gitReading) return Reflect.apply(target, thisArg, call)
      const label = 'starting a process (Bun.spawnSync)'
      const [first, second] = call
      const options = (Array.isArray(first) ? second : first) ?? {}
      const cmd = Array.isArray(first) ? first : options.cmd
      if (!Array.isArray(cmd) || cmd[0] !== 'git') refuse(label)
      const read = quietRead(label, cmd.slice(1).map(String), options.cwd, options.env)
      const { cwd, timeout, maxBuffer, stdio } = options
      const kept = (output: unknown) => (piped(output) ? 'pipe' : 'ignore')
      const result: any = asGit(() =>
        Reflect.apply(target, thisArg, [
          ['git', ...read.args],
          given({
            cwd,
            timeout,
            maxBuffer,
            env: read.env,
            stdout: kept(options.stdout ?? stdio?.[1]),
            stderr: kept(options.stderr ?? stdio?.[2]),
          }),
        ]),
      )
      if (!result.success) read.failed()
      return result
    },
  })
}

/** A write to stdout or stderr by its number goes round the redaction. */
const notToTerminal = ([fd]: unknown[]) => fd !== 1 && fd !== 2

/** `open` for reading: no flag, a callback in its place, or a read-only one. */
function opensToRead(args: unknown[]): boolean {
  const flags = args[1]
  if (flags === undefined || flags === null || typeof flags === 'function') return true
  if (typeof flags === 'string') return ['r', 'rs', 'sr'].includes(flags)
  const { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND } = require('node:fs').constants
  return (Number(flags) & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND)) === 0
}

function requestsToRead(args: unknown[]): boolean {
  const methods = args.map((arg) => (arg as { method?: unknown } | null)?.method)
  const method = methods.find((each) => typeof each === 'string') as string | undefined
  return READING.has((method ?? 'GET').toUpperCase())
}

const FILE_WRITES = [
  'appendFile',
  'chmod',
  'chown',
  'copyFile',
  'cp',
  'fchmod',
  'fchown',
  'ftruncate',
  'futimes',
  'lchmod',
  'lchown',
  'link',
  'lutimes',
  'mkdir',
  'mkdtemp',
  'rename',
  'rm',
  'rmdir',
  'symlink',
  'truncate',
  'unlink',
  'utimes',
  'writeFile',
]

/** Put the wrappers on, once. Call it before anything under a hold is imported. */
export function installReadOnly(): void {
  if (installed) return
  installed = true
  own = { env: { ...process.env }, project: projectFolder(process.cwd()) }
  // Bun makes these streams on first use, by opening a file writer.
  void process.stdout
  void process.stderr

  const childProcess = require('node:child_process')
  for (const name of ['exec', 'execFile', 'fork', 'spawn']) {
    wrap(childProcess, name, `starting a process (child_process.${name})`)
  }
  guardGitStarts(childProcess)
  wrap(childProcess.ChildProcess?.prototype, 'spawn', 'starting a process (ChildProcess.spawn)')
  wrap(require('node:cluster'), 'fork', 'starting a process (cluster.fork)')
  wrap(require('node:worker_threads'), 'Worker', 'starting a worker')

  const fs = require('node:fs')
  const promises = require('node:fs/promises')
  for (const name of FILE_WRITES) {
    wrap(fs, name, `writing a file (fs.${name})`)
    wrap(fs, `${name}Sync`, `writing a file (fs.${name}Sync)`)
    wrap(promises, name, `writing a file (fs/promises.${name})`)
    if (fs.promises !== promises) wrap(fs.promises, name, `writing a file (fs.promises.${name})`)
  }
  for (const name of ['createWriteStream', 'WriteStream', 'FileWriteStream'])
    wrap(fs, name, `writing a file (fs.${name})`)
  for (const name of ['write', 'writeSync', 'writev', 'writevSync'])
    wrap(fs, name, `writing to the terminal (fs.${name})`, notToTerminal)
  wrap(fs, 'open', 'opening a file to write (fs.open)', opensToRead)
  wrap(fs, 'openSync', 'opening a file to write (fs.openSync)', opensToRead)
  wrap(promises, 'open', 'opening a file to write (fs/promises.open)', opensToRead)
  guardHandles(promises)
  if (fs.promises !== promises) guardHandles(fs.promises)
  wrap(require('node:v8'), 'writeHeapSnapshot', 'writing a file (v8.writeHeapSnapshot)')
  wrap(process.report, 'writeReport', 'writing a file (process.report.writeReport)')

  for (const name of ['net', 'tls']) {
    const socket = require(`node:${name}`)
    wrap(socket, 'connect', `opening a socket (${name}.connect)`)
    wrap(socket, 'createConnection', `opening a socket (${name}.createConnection)`)
  }
  // `new net.Socket().connect()` goes through neither of those.
  wrap(require('node:net').Socket?.prototype, 'connect', 'opening a socket (Socket.connect)')
  for (const name of ['http', 'https']) {
    const http = require(`node:${name}`)
    for (const call of ['request', 'get'])
      wrap(http, call, 'sending a request that writes', requestsToRead)
  }
  // Node's private name for the same class is, in Bun, an object of its own.
  for (const name of ['node:http', 'node:_http_client'])
    wrap(require(name), 'ClientRequest', 'sending a request that writes', requestsToRead)
  wrap(require('node:http2'), 'connect', 'opening a connection (http2.connect)')
  const dgram = require('node:dgram')
  wrap(dgram, 'createSocket', 'opening a socket (dgram.createSocket)')
  wrap(dgram, 'Socket', 'opening a socket (dgram.Socket)')

  // Bun's own `undici`, which an installed one does not replace.
  const undici = require('undici')
  wrap(undici, 'fetch', 'sending a request that writes (undici.fetch)', ([input, init]) =>
    READING.has(methodOf(input, init as RequestInit | undefined)),
  )
  wrap(undici, 'request', 'sending a request that writes (undici.request)', requestsToRead)
  for (const name of ['stream', 'pipeline', 'connect', 'upgrade', 'getGlobalDispatcher'])
    wrap(undici, name, `sending a request (undici.${name})`)
  for (const name of ['Client', 'Pool', 'BalancedPool', 'Agent', 'ProxyAgent', 'WebSocket'])
    wrap(undici, name, `opening a connection (undici.${name})`)

  guardBunPackages()

  const sqlite = require('bun:sqlite')
  for (const name of ['Database', 'default'])
    sealed(sqlite, name, 'opening a database (bun:sqlite)')

  const bun = Bun as any
  for (const name of ['spawn', 'openInEditor', 'Terminal'])
    wrap(bun, name, `starting a process (Bun.${name})`)
  guardBunSpawnSync(bun)
  guardShell(bun)
  wrap(bun.cron, 'remove', 'changing the crontab (Bun.cron.remove)')
  wrap(bun, 'cron', 'changing the crontab (Bun.cron)')
  wrap(bun, 'write', 'writing a file (Bun.write)')
  wrap(bun, 'mmap', 'mapping a file for writing (Bun.mmap)')
  wrap(bun, 'build', 'writing a build (Bun.build)')
  wrap(bun.Archive, 'write', 'writing a file (Bun.Archive.write)')
  wrap(bun, 'Archive', 'writing an archive (Bun.Archive)')
  for (const name of ['connect', 'listen', 'serve', 'udpSocket'])
    wrap(bun, name, `opening a socket (Bun.${name})`)
  for (const name of ['SQL', 'sql', 'postgres'])
    sealed(bun, name, `opening a database (Bun.${name})`)
  for (const name of ['S3Client', 's3']) sealed(bun, name, `calling an object store (Bun.${name})`)
  for (const name of ['RedisClient', 'redis']) sealed(bun, name, `calling Redis (Bun.${name})`)
  // Its methods can't be replaced, so the object is.
  const secrets = bun.secrets
  if (secrets) {
    bun.secrets = {
      get: secrets.get.bind(secrets),
      set: guarded(secrets.set.bind(secrets), 'writing to the keychain (Bun.secrets.set)'),
      delete: guarded(secrets.delete.bind(secrets), 'writing to the keychain (Bun.secrets.delete)'),
    }
  }
  // Every `Bun.file`, a slice of one, stdout and stderr: all are Blobs.
  for (const name of ['delete', 'unlink', 'write', 'writer'])
    wrap(Blob.prototype, name, `writing a file (Bun.file().${name})`)

  const globals = globalThis as any
  wrap(globals, 'WebSocket', 'opening a socket (WebSocket)')
  wrap(globals, 'Worker', 'starting a worker')
  wrap(process, 'kill', 'signalling a process')
  // A module that ends the run would end it with no plan, and exit 0.
  for (const name of ['exit', 'reallyExit', 'abort', 'execve'])
    wrap(process, name, `ending the run (process.${name})`)
}

function methodOf(input: unknown, init: RequestInit | undefined): string {
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
  return method.toUpperCase()
}

/** `before`, sending only reads while a hold is out. */
function readingFetch(before: typeof fetch): typeof fetch {
  const reading = async (input: any, init?: RequestInit) => {
    if (held > 0) {
      const method = methodOf(input, init)
      if (!READING.has(method) && !isLedgerRead(method, input, init)) {
        const url = input instanceof Request ? input.url : String(input)
        // Without its query: a signature or a key may be in one.
        refuse(`${method} ${url.split('?')[0]}`)
      }
    }
    return before(input, init)
  }
  return Object.assign(reading, before) as typeof fetch
}

/**
 * Hold everything to reading until the returned function is called. `fetch` is
 * wrapped here and not at install, so that whatever stands in for it by now
 * (the key broker's routing, a test's stub) is behind the guard.
 */
export function holdReadOnly(): () => void {
  installReadOnly()
  const before = globalThis.fetch
  globalThis.fetch = readingFetch(before)
  held += 1
  let released = false
  return () => {
    if (released) return
    released = true
    held -= 1
    globalThis.fetch = before
  }
}

/**
 * Run `body` and hand back what was refused meanwhile, so that a module which
 * caught the error and answered "nothing to do" is not taken at its word.
 */
export async function collectingRefusals<T>(
  body: () => Promise<T>,
): Promise<{ refused: string[]; result?: T; error?: unknown }> {
  const refused: string[] = []
  const before = record
  record = refused
  try {
    return { refused, result: await body() }
  } catch (error) {
    return { refused, error }
  } finally {
    record = before
  }
}
