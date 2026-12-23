// What `zbc plan` holds while a module's code runs (ADR-0029): `fetch` reads and
// nothing else, no process starts, no file is written.
//
// The wrappers go onto the builtins once and pass everything through until a
// hold is taken. They have to be there BEFORE anything imports the builtin:
// Bun copies a builtin's named exports at its first import, and every later
// `import { spawnSync }` gets the copy. So `src/index.ts` installs them ahead
// of the rest of the CLI, and this file imports neither `fs` nor
// `child_process` itself.
//
// This guards against a module's mistake, not against code written to get
// round it (`bun:ffi`, `bun:sqlite` and a re-bound native are not wrapped).

import { createRequire } from 'node:module'
import { promisify } from 'node:util'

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
  constructor(what: string) {
    super(`zbc plan writes nothing: ${what} was refused`)
    this.name = 'WriteRefused'
  }
}

function refuse(what: string): never {
  record?.push(what)
  throw new WriteRefused(what)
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
  'link',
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
  // Bun makes these streams on first use, by opening a file writer.
  void process.stdout
  void process.stderr

  const childProcess = require('node:child_process')
  for (const name of [
    'exec',
    'execFile',
    'execFileSync',
    'execSync',
    'fork',
    'spawn',
    'spawnSync',
  ]) {
    wrap(childProcess, name, `starting a process (child_process.${name})`)
  }

  const fs = require('node:fs')
  const promises = require('node:fs/promises')
  for (const name of FILE_WRITES) {
    wrap(fs, name, `writing a file (fs.${name})`)
    wrap(fs, `${name}Sync`, `writing a file (fs.${name}Sync)`)
    wrap(promises, name, `writing a file (fs/promises.${name})`)
    if (fs.promises !== promises) wrap(fs.promises, name, `writing a file (fs.promises.${name})`)
  }
  wrap(fs, 'createWriteStream', 'writing a file (fs.createWriteStream)')
  wrap(fs, 'open', 'opening a file to write (fs.open)', opensToRead)
  wrap(fs, 'openSync', 'opening a file to write (fs.openSync)', opensToRead)
  wrap(promises, 'open', 'opening a file to write (fs/promises.open)', opensToRead)

  for (const name of ['net', 'tls']) {
    const socket = require(`node:${name}`)
    wrap(socket, 'connect', `opening a socket (${name}.connect)`)
    wrap(socket, 'createConnection', `opening a socket (${name}.createConnection)`)
  }
  for (const name of ['http', 'https']) {
    wrap(require(`node:${name}`), 'request', `sending a request that writes`, requestsToRead)
  }

  const bun = Bun as any
  for (const name of ['spawn', 'spawnSync', '$'])
    wrap(bun, name, `starting a process (Bun.${name})`)
  wrap(bun, 'write', 'writing a file (Bun.write)')
  wrap(bun, 'connect', 'opening a socket (Bun.connect)')
  wrap(bun, 'listen', 'opening a socket (Bun.listen)')
  const file = bun.file
  bun.file = new Proxy(file, {
    apply(target, thisArg, args) {
      const made = Reflect.apply(target, thisArg, args) as any
      for (const name of ['delete', 'unlink', 'write', 'writer']) {
        if (typeof made[name] !== 'function') continue
        const original = made[name].bind(made)
        Object.defineProperty(made, name, {
          value: guarded(original, `writing a file (Bun.file().${name})`),
          configurable: true,
          writable: true,
        })
      }
      return made
    },
  })

  const globals = globalThis as any
  wrap(globals, 'WebSocket', 'opening a socket (WebSocket)')
  wrap(globals, 'Worker', 'starting a worker')
  wrap(process, 'kill', 'signalling a process')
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
