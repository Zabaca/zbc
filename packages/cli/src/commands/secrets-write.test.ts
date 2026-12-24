import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { parse as parseYaml } from 'yaml'
import { encryptForChannel } from '../../templates/apps/secret-relay/src/crypto'
import { createRelay } from '../../templates/apps/secret-relay/src/relay'
import { findSopsConfig } from '../engine/recipients'
import { writeSecrets } from '../engine/secrets'
import { cleanupProjects, makeProject, runCli, spawnCli } from './fixtures'

/**
 * A secrets file that is encrypted is only ever written back encrypted, by
 * every command that writes one, wherever the project's .sops.yaml is and
 * whether or not a rule of it covers the file. A value written plain into such
 * a file goes out with the next commit.
 */

const FIXTURES = path.join(import.meta.dir, '../engine/fixtures.ts')
const SECRETS = 'packages/infra/environments/production/secrets.yaml'
const NEW = 'brand-new-value'

let keys: { secret: string; public: string }
let other: { secret: string; public: string }

function keygen() {
  const out = execFileSync('age-keygen', { stdio: ['ignore', 'pipe', 'ignore'] }).toString()
  return {
    secret: out.match(/AGE-SECRET-KEY-\S+/)![0],
    public: out.match(/public key: (\S+)/)![1]!,
  }
}

beforeAll(() => {
  keys = keygen()
  other = keygen()
})

const dirs: string[] = []
afterEach(() => {
  cleanupProjects()
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

/** `plain`, encrypted to `recipient`, with no rule of the project's in play. */
function encrypted(plain: string, recipient: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-write-'))
  dirs.push(dir)
  fs.writeFileSync(path.join(dir, 'rule.yaml'), `creation_rules:\n  - age: ${recipient}\n`)
  const args = ['--config', path.join(dir, 'rule.yaml'), '-e', '--input-type', 'yaml']
  return execFileSync('sops', [...args, '--output-type', 'yaml', '/dev/stdin'], {
    input: plain,
  }).toString()
}

const env = () => ({ SOPS_AGE_KEY: keys.secret })

/** A module with an action that stores a secret, in this environment or another. */
const MINT = `
  import { fakeModule } from '${FIXTURES}'
  export default fakeModule('door', {
    apply: async () => ({}),
    actions: {
      mint: {
        description: 'Store a secret',
        run: async (_c, ctx) => {
          const to = process.env.TARGET_ENV
          await ctx.storeSecret('NEW_KEY', '${NEW}', to ? { environment: to } : undefined)
        },
      },
    },
  }).instance({ name: 'door', config: {} })
`

/** What is beside a secrets file that is, or was copied from, one. */
const beside = (file: string) =>
  fs.readdirSync(path.dirname(file)).filter((name) => name.includes('secrets'))

/** A PATH whose sops runs `script` and, unless that ended it, the real sops. */
function fakeSops(script: string): string {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-write-'))
  dirs.push(bin)
  fs.writeFileSync(
    path.join(bin, 'sops'),
    `#!/bin/sh\n${script}\nexec ${Bun.which('sops')} "$@"\n`,
    {
      mode: 0o755,
    },
  )
  return `${bin}:${process.env.PATH}`
}

/** Run `work` in this process with `PATH`, and the key that opens the file. */
async function withSops(PATH: string, work: () => unknown): Promise<void> {
  const held = { PATH: process.env.PATH, SOPS_AGE_KEY: process.env.SOPS_AGE_KEY }
  Object.assign(process.env, { PATH, SOPS_AGE_KEY: keys.secret })
  try {
    await work()
  } finally {
    process.env.PATH = held.PATH
    if (held.SOPS_AGE_KEY === undefined) delete process.env.SOPS_AGE_KEY
    else process.env.SOPS_AGE_KEY = held.SOPS_AGE_KEY
  }
}

type Layout = 'one folder up' | 'nowhere' | 'at the root, its rule for other files'

/** A project with an encrypted secrets.yaml, and its .sops.yaml where `layout` says. */
function project(layout: Layout, instances: Record<string, string> = {}) {
  const made = makeProject({ secrets: encrypted('OLD_KEY: old-value\n', keys.public), instances })
  let root = made
  if (layout === 'one folder up') {
    root = path.join(made, 'deploy')
    fs.mkdirSync(path.join(made, '.git'))
    fs.mkdirSync(root)
    for (const entry of ['zbc.config.ts', 'package.json', 'packages']) {
      fs.renameSync(path.join(made, entry), path.join(root, entry))
    }
    fs.writeFileSync(path.join(made, '.sops.yaml'), `creation_rules:\n  - age: ${keys.public}\n`)
  }
  if (layout === 'at the root, its rule for other files') {
    fs.writeFileSync(
      path.join(root, '.sops.yaml'),
      `creation_rules:\n  - path_regex: nothing-here\n    age: ${other.public}\n`,
    )
  }
  return { root, file: path.join(root, SECRETS) }
}

const read = (file: string) => fs.readFileSync(file, 'utf8')
const recipients = (file: string): string[] =>
  parseYaml(read(file)).sops.age.map((entry: { recipient: string }) => entry.recipient)
const decrypted = (file: string) =>
  parseYaml(execFileSync('sops', ['-d', file], { env: { ...process.env, ...env() } }).toString())

/** Still encrypted, to the same key, holding the old value and the new one. */
function expectSealed(file: string, added: Record<string, string> = { NEW_KEY: NEW }): void {
  for (const value of Object.values(added)) expect(read(file)).not.toContain(value)
  expect(recipients(file)).toEqual([keys.public])
  expect(decrypted(file)).toEqual({ OLD_KEY: 'old-value', ...added })
  // Nothing left beside it, encrypted or not.
  expect(fs.readdirSync(path.dirname(file)).filter((name) => name.includes('secrets'))).toEqual([
    'secrets.yaml',
  ])
}

/** Play the browser: wait for the channel, submit `values`. */
async function submit(cli: ReturnType<typeof spawnCli>, values: Record<string, string>) {
  const url = new URL(await cli.waitForStdout(/(http:\/\/\S+\/channels\/\S+#\S+)/))
  await fetch(`${url.origin}${url.pathname}/submission`, {
    method: 'POST',
    body: JSON.stringify(await encryptForChannel(url.hash.slice(1), JSON.stringify(values))),
  })
  return cli.result
}

async function withRelay(work: (url: string) => Promise<void>): Promise<void> {
  const server = Bun.serve({ port: 0, fetch: createRelay().fetch })
  try {
    await work(`http://localhost:${server.port}`)
  } finally {
    server.stop(true)
  }
}

for (const layout of [
  'one folder up',
  'nowhere',
  'at the root, its rule for other files',
] as const) {
  describe(`an encrypted secrets.yaml, .sops.yaml ${layout}`, () => {
    test('zbc secret request writes it encrypted', async () => {
      const { root, file } = project(layout)

      await withRelay(async (relay) => {
        const cli = spawnCli(root, ['secret', 'request', 'NEW_KEY', '--relay', relay], env())
        expect((await submit(cli, { NEW_KEY: NEW })).exitCode).toBe(0)
      })

      expectSealed(file)
    }, 20000)

    test('zbc add, collecting what a module needs, writes it encrypted', async () => {
      const { root, file } = project(layout)
      const module = path.join(root, 'packages/infra/modules/turso')
      fs.mkdirSync(module, { recursive: true })
      fs.writeFileSync(
        path.join(module, 'registry.json'),
        JSON.stringify({ name: 'turso', secrets: ['TURSO_API_TOKEN'] }),
      )

      await withRelay(async (relay) => {
        fs.writeFileSync(
          path.join(root, 'packages/infra/environments/production/secret-relay.ts'),
          `const id = { parse: (x) => x }
export default {
  name: 'secret-relay', moduleName: 'cloudflare', imports: [], config: {},
  _definition: { configSchema: id, outputsSchema: id,
    apply: async () => ({ deployUrl: '${relay}', workerName: 'secret-relay' }) },
}
`,
        )
        const cli = spawnCli(root, ['add', 'turso'], env())
        expect((await submit(cli, { TURSO_API_TOKEN: NEW })).exitCode).toBe(0)
      })

      expectSealed(file, { TURSO_API_TOKEN: NEW })
    }, 20000)

    test('a secret an action stores is written encrypted', async () => {
      const { root, file } = project(layout, { 'door.ts': MINT })

      const result = await runCli(root, ['run', 'production', 'door', 'mint'], env())

      expect(result.exitCode).toBe(0)
      expectSealed(file)
    })

    test('zbc secret edit saves it encrypted', async () => {
      const { root, file } = project(layout)
      const { decryptWithDocumentKey, encryptWithDocumentKey } =
        await import('../../templates/apps/secret-relay/src/crypto')

      await withRelay(async (relay) => {
        const cli = spawnCli(root, ['secret', 'edit', 'production', '--relay', relay], env())
        const url = new URL(await cli.waitForStdout(/(http:\/\/\S+\/channels\/\S+#\S+)/))
        const base = `${url.origin}${url.pathname}`
        const key = url.hash.slice(1)
        const doc = (await (await fetch(`${base}/document`)).json()) as { iv: string; ct: string }
        const edited = `${await decryptWithDocumentKey(key, doc)}NEW_KEY: ${NEW}\n`
        await fetch(`${base}/submission`, {
          method: 'POST',
          body: JSON.stringify({ document: await encryptWithDocumentKey(key, edited) }),
        })
        expect((await cli.result).exitCode).toBe(0)
      })

      expectSealed(file)
    }, 20000)
  })
}

test('one folder up: reading sees the file as encrypted, and so does list --check', async () => {
  const { root } = project('one folder up')

  const got = await runCli(root, ['secret', 'get', 'production', 'OLD_KEY'], env())
  const checked = await runCli(root, ['list', 'production', '--check'], env())

  expect(got.stdout.trim()).toBe('old-value')
  expect(checked.stderr).not.toContain('⚠')
})

describe('a write that cannot be made', () => {
  test('leaves the file as it was when this machine has no key for it', async () => {
    const { root, file } = project('nowhere', { 'door.ts': MINT })
    const before = read(file)

    const result = await runCli(root, ['run', 'production', 'door', 'mint'], {
      SOPS_AGE_KEY: other.secret,
    })

    expect(result.exitCode).not.toBe(0)
    expect(result.stdout + result.stderr).not.toContain(NEW)
    expect(read(file)).toBe(before)
    expect(fs.readdirSync(path.dirname(file)).filter((n) => n.includes('secrets'))).toEqual([
      'secrets.yaml',
    ])
  })

  test('writes none of several values when a later one fails', async () => {
    const { root, file } = project('nowhere')
    const before = read(file)
    // A sops that takes the first value and refuses the second.
    const PATH = fakeSops(`case "$*" in *SECOND*) echo refused >&2; exit 1 ;; esac`)

    await withSops(PATH, () =>
      expect(
        writeSecrets(root, path.dirname(file), { FIRST: 'one', SECOND: 'two' }),
      ).rejects.toThrow('secrets.yaml is as it was'),
    )

    expect(read(file)).toBe(before)
    expect(beside(file)).toEqual(['secrets.yaml'])
  })

  test('with a sops too old to take a value on stdin, says so before anyone is asked', async () => {
    const { root, file } = project('nowhere')
    const before = read(file)
    const PATH = fakeSops(
      `case "$*" in "set --help") echo 'sops set file index value'; exit 0 ;; esac`,
    )

    await withRelay(async (relay) => {
      const result = await runCli(root, ['secret', 'request', 'NEW_KEY', '--relay', relay], {
        ...env(),
        PATH,
      })

      expect(result.exitCode).not.toBe(0)
      expect(result.stderr).toContain('sops 3.11 or later')
      expect(result.stdout).not.toContain('/channels/')
    })
    expect(read(file)).toBe(before)
  })
})

// Whatever sops answers, and whatever rule it went by: what it wrote is read
// before it takes a file's place.
describe('a sops that exits 0 and writes a value plain', () => {
  const SET = `case "$1$2" in "set--value-stdin") printf 'NEW_KEY: %s\\n' "$(cat)" >> "$3"; exit 0 ;; esac`
  const ENCRYPT = `case "$*" in *" -e "*) cat; printf 'sops:\\n  version: 3\\n'; exit 0 ;; esac`

  test('leaves an encrypted file as it was', async () => {
    const { root, file } = project('nowhere')
    const before = read(file)

    await withSops(fakeSops(SET), () =>
      expect(writeSecrets(root, path.dirname(file), { NEW_KEY: NEW })).rejects.toThrow(
        'NEW_KEY would be left unencrypted',
      ),
    )

    expect(read(file)).toBe(before)
    expect(beside(file)).toEqual(['secrets.yaml'])
  })

  test('starts no new file', async () => {
    const { root } = project('one folder up')
    const dir = path.join(root, 'packages/infra/environments/host')
    fs.mkdirSync(dir)

    await withSops(fakeSops(ENCRYPT), () =>
      expect(writeSecrets(root, dir, { NEW_KEY: NEW })).rejects.toThrow(
        'NEW_KEY would be left unencrypted',
      ),
    )

    expect(fs.readdirSync(dir)).toEqual([])
  })
})

// As an earlier zbc could leave one. sops refuses such a file, and says the
// value in refusing it.
describe('a file that already holds a plain value', () => {
  const damaged = () => {
    const made = project('nowhere', { 'door.ts': MINT })
    fs.appendFileSync(made.file, 'LOOSE_KEY: loose-value\n')
    return made
  }
  const commands: [string, (relay: string) => string[]][] = [
    ['a secret an action stores', () => ['run', 'production', 'door', 'mint']],
    ['zbc secret request', (relay) => ['secret', 'request', 'NEW_KEY', '--relay', relay]],
    ['zbc secret edit', (relay) => ['secret', 'edit', 'production', '--relay', relay]],
  ]

  for (const [name, args] of commands) {
    test(`${name} names the key, never the value, and writes nothing`, async () => {
      const { root, file } = damaged()
      const before = read(file)

      await withRelay(async (relay) => {
        const result = await runCli(root, args(relay), env())

        expect(result.exitCode).not.toBe(0)
        expect(result.stderr + result.stdout).toContain('LOOSE_KEY')
        expect(result.stderr + result.stdout).not.toContain('loose-value')
        expect(result.stdout).not.toContain('/channels/')
      })
      expect(read(file)).toBe(before)
    }, 20000)
  }
})

test('a value is never in the arguments of a command', async () => {
  const { root, file } = project('nowhere')
  const log = path.join(path.dirname(root), `${path.basename(root)}.argv`)
  dirs.push(log)

  await withSops(fakeSops(`echo "$@" >> '${log}'`), () =>
    writeSecrets(root, path.dirname(file), { NEW_KEY: NEW }),
  )

  expect(read(log)).toContain('--value-stdin')
  expect(read(log)).not.toContain(NEW)
  // Nor is the file worked on inside the project, where a stopped run would leave it.
  expect(read(log)).not.toContain(root)
})

test('a file that was plain is said to be encrypted now, and by which rule', async () => {
  const { root, file } = project('one folder up', { 'door.ts': MINT })
  fs.writeFileSync(file, 'OLD_KEY: old-value\n')

  const result = await runCli(root, ['run', 'production', 'door', 'mint'], env())

  expect(result.stdout).toContain(`${SECRETS} is now encrypted, by the rule in ../.sops.yaml`)
  expectSealed(file)
})

test('a .sops.yaml is looked for no further than the repository, or the project outside one', () => {
  const above = fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-write-'))
  dirs.push(above)
  const repo = path.join(above, 'repo')
  const root = path.join(repo, 'deploy')
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(path.join(above, '.sops.yaml'), '')
  expect(findSopsConfig(root)).toBeUndefined()

  fs.writeFileSync(path.join(repo, '.sops.yaml'), '')
  expect(findSopsConfig(root)).toBeUndefined()
  fs.mkdirSync(path.join(repo, '.git'))
  expect(findSopsConfig(root)).toBe(path.join(repo, '.sops.yaml'))
})

describe('an environment with no secrets.yaml yet', () => {
  const otherEnvironment = (root: string) => {
    const dir = path.join(root, 'packages/infra/environments/host')
    fs.mkdirSync(dir)
    return path.join(dir, 'secrets.yaml')
  }

  test('is encrypted by the rule a .sops.yaml one folder up has for it', async () => {
    const { root } = project('one folder up', { 'door.ts': MINT })
    const file = otherEnvironment(root)

    const result = await runCli(root, ['run', 'production', 'door', 'mint'], {
      ...env(),
      TARGET_ENV: 'host',
    })

    expect(result.exitCode).toBe(0)
    expect(read(file)).not.toContain(NEW)
    expect(decrypted(file)).toEqual({ NEW_KEY: NEW })
  })

  for (const layout of ['nowhere', 'at the root, its rule for other files'] as const) {
    test(`is not started plain beside encrypted ones, .sops.yaml ${layout}`, async () => {
      const { root } = project(layout, { 'door.ts': MINT })
      const file = otherEnvironment(root)

      const result = await runCli(root, ['run', 'production', 'door', 'mint'], {
        ...env(),
        TARGET_ENV: 'host',
      })

      expect(result.exitCode).not.toBe(0)
      expect(result.stderr + result.stdout).toContain('.sops.yaml')
      expect(fs.existsSync(file)).toBe(false)
    })
  }

  test('nor is one that holds nothing yet', async () => {
    const { root } = project('nowhere', { 'door.ts': MINT })
    const file = otherEnvironment(root)
    fs.writeFileSync(file, '')

    const result = await runCli(root, ['run', 'production', 'door', 'mint'], {
      ...env(),
      TARGET_ENV: 'host',
    })

    expect(result.exitCode).not.toBe(0)
    expect(read(file)).toBe('')
  })

  test('is written plain where the project has nothing encrypted (--no-sops)', async () => {
    const root = makeProject({ instances: { 'door.ts': MINT } })

    const result = await runCli(root, ['run', 'production', 'door', 'mint'])

    expect(result.exitCode).toBe(0)
    expect(parseYaml(read(path.join(root, SECRETS)))).toEqual({ NEW_KEY: NEW })
  })
})
