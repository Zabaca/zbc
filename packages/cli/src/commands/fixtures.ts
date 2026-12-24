import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

/**
 * The CLI-level test seam: a throwaway zbc project on disk, and the real `zbc`
 * binary run against it as a subprocess. argv in, exit code + stdout + files
 * out — nothing reaches inside a command.
 *
 * It lives here rather than inside one test file because three commands now
 * need it (`secret`, `apply --json`, `list`), and a second copy is how the two
 * would drift about what a minimal project contains.
 */

const CLI = path.join(import.meta.dir, '../index.ts')

const createdRoots: string[] = []

export interface ProjectOptions {
  /** The one environment the project declares. Default `production`. */
  env?: string
  /** Contents of `packages/infra/environments/<env>/secrets.yaml`. Omit for none. */
  secrets?: string
  /** Instance files to write into the environment directory, by file name. */
  instances?: Record<string, string>
}

/** Minimal zbc project: zbc.config.ts + one environment dir. */
export function makeProject(opts: ProjectOptions = {}): string {
  const env = opts.env ?? 'production'
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-cli-test-'))
  createdRoots.push(root)
  fs.writeFileSync(
    path.join(root, 'zbc.config.ts'),
    `export default { project: 'testproj', environments: ['${env}'] }\n`,
  )
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'testproj', workspaces: ['packages/*'], private: true }),
  )
  const infraDir = path.join(root, 'packages/infra')
  fs.mkdirSync(infraDir, { recursive: true })
  fs.writeFileSync(path.join(infraDir, 'package.json'), JSON.stringify({ name: 'infra' }))
  const envDir = path.join(root, 'packages/infra/environments', env)
  fs.mkdirSync(envDir, { recursive: true })
  if (opts.secrets !== undefined) {
    fs.writeFileSync(path.join(envDir, 'secrets.yaml'), opts.secrets)
  }
  for (const [file, source] of Object.entries(opts.instances ?? {})) {
    fs.writeFileSync(path.join(envDir, file), source)
  }
  return root
}

/** Remove every project `makeProject` created. Call from the suite's `afterEach`. */
export function cleanupProjects(): void {
  for (const root of createdRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

export interface CliResult {
  exitCode: number
  stdout: string
  stderr: string
}

export interface CliProc {
  proc: ReturnType<typeof Bun.spawn>
  /** Resolves with all captured stdout once the process exits. */
  result: Promise<CliResult>
  /** Waits until stdout matches `re`, returning the first capture group (or whole match). */
  waitForStdout(re: RegExp): Promise<string>
}

/** Spawn the CLI without waiting for exit, so the test can play the browser. */
export function spawnCli(cwd: string, args: string[], env: Record<string, string> = {}): CliProc {
  const proc = Bun.spawn(['bun', CLI, ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, ...env },
  })
  let stdoutSoFar = ''
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader()
  const decoder = new TextDecoder()
  const waiters: Array<{ re: RegExp; resolve: (m: string) => void }> = []
  const capture = (m: RegExpMatchArray): string => m[1] ?? m[0]
  const drained = (async () => {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      stdoutSoFar += decoder.decode(value, { stream: true })
      for (let i = waiters.length - 1; i >= 0; i--) {
        const waiter = waiters[i]!
        const m = stdoutSoFar.match(waiter.re)
        if (m) {
          waiters.splice(i, 1)
          waiter.resolve(capture(m))
        }
      }
    }
    return stdoutSoFar
  })()
  return {
    proc,
    result: (async () => {
      const [stdout, stderr, exitCode] = await Promise.all([
        drained,
        new Response(proc.stderr as ReadableStream).text(),
        proc.exited,
      ])
      return { exitCode, stdout, stderr }
    })(),
    waitForStdout(re: RegExp) {
      const m = stdoutSoFar.match(re)
      if (m) return Promise.resolve(capture(m))
      return new Promise<string>((resolve) => waiters.push({ re, resolve }))
    },
  }
}

/**
 * The line an old Bun gets says something of the machine the tests run on, not
 * of the command, so it is left out of `stderr` here (`bun-version.test.ts`
 * reads it).
 */
const OLD_BUN_LINE = /^⚠ Bun [^\n]*can hang on this version[^\n]*\n/m

/** Run the CLI to completion. */
export async function runCli(
  cwd: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<CliResult> {
  const proc = Bun.spawn(['bun', CLI, ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, ...env },
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { exitCode, stdout, stderr: stderr.replace(OLD_BUN_LINE, '') }
}

/** Text that YAML, or sops's reading of it, takes for something else. */
export const NASTY_VALUES: string[] = [
  '2024-06-20',
  '2024-06-20T10:11:12Z',
  '2024-6-2 10:11:12',
  '10:11:12',
  '190:20:30',
  '1_000',
  '0x1F',
  '0o17',
  '0b101',
  '017',
  '007',
  '1e3',
  '.5',
  '5.',
  '+1',
  '-0',
  '.inf',
  '.nan',
  '123456789012345678901234567890',
  '9007199254740993',
  '1.10',
  'yes',
  'no',
  'on',
  'off',
  'y',
  'true',
  'False',
  'null',
  'Null',
  '~',
  '<<',
  '=',
  '',
  ' ',
  ' lead',
  'trail ',
  '\tlead tab',
  'mid\ttab',
  'a: b',
  'a #b',
  '# c',
  '- d',
  '[e]',
  '{f}',
  '&g',
  '*h',
  '!i',
  '|',
  '>',
  '%j',
  '@k',
  '`l',
  '"m"',
  "'n'",
  'back\\slash',
  ':',
  '?',
  'two\nlines',
  'two\nlines\n',
  '\nstarts with one',
  'ends with two\n\n',
  'cr\r\nlf',
  '  in\n  dented',
  'café ☕ 𝄞',
  'sep\u2028arator',
  'next\u0085line',
  'del\u007f',
  'bom\ufeff',
  'nul\u0000',
  '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----\n',
  `long ${'word '.repeat(60)}end`,
]

/** Each nasty value under its own name, and under a name that is as nasty. */
export const nastySecrets = (): Record<string, string> =>
  Object.fromEntries([
    ...NASTY_VALUES.map((value, index) => [`V${index}`, value]),
    ...['2024-06-20', '1_000', '0x1F', '123', 'yes', 'null', '~', 'a: b', '# c', ' pad '].map(
      (name) => [name, `under ${name}`],
    ),
  ])
