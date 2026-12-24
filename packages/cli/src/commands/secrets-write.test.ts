import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { encryptForChannel } from '../../templates/apps/secret-relay/src/crypto'
import { createRelay } from '../../templates/apps/secret-relay/src/relay'
import { findSopsConfig } from '../engine/recipients'
import { writeSecrets } from '../engine/secrets'
import { cleanupProjects, makeProject, nastySecrets, runCli, spawnCli } from './fixtures'

/**
 * A secrets file that is encrypted is only ever written back encrypted, by
 * every command that writes one, wherever the project's .sops.yaml is and
 * whether or not a rule of it covers the file. A value written plain into such
 * a file goes out with the next commit.
 */

const FIXTURES = path.join(import.meta.dir, '../engine/fixtures.ts')
// `sops set` takes a value on stdin from 3.11; what is about that is skipped below it.
const SET_ON_STDIN = execFileSync('sops', ['set', '--help']).toString().includes('value-stdin')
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

  test.skipIf(!SET_ON_STDIN)('writes none of several values when a later one fails', async () => {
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
})

describe('with a sops too old to take a value on stdin', () => {
  // As 3.9 and 3.10 answer: `set` takes its value as an argument and no other way.
  const OLD = `case "$1 $2" in "set --help") echo 'sops set file index value'; exit 0 ;; "set "*) exit 1 ;; esac`

  test('a file encrypted to age keys alone is read and written whole', async () => {
    const { root, file } = project('nowhere')

    await withRelay(async (relay) => {
      const cli = spawnCli(root, ['secret', 'request', 'NEW_KEY', '--relay', relay], {
        ...env(),
        PATH: fakeSops(OLD),
      })
      expect((await submit(cli, { NEW_KEY: NEW })).exitCode).toBe(0)
    })

    expectSealed(file)
  }, 20000)

  test('any other is refused before anyone is asked', async () => {
    const { root, file } = project('nowhere')
    const doc = parseYaml(read(file))
    doc.sops.pgp = [{ fp: 'ABCD', enc: 'x' }]
    fs.writeFileSync(file, stringifyYaml(doc))
    const before = read(file)

    await withRelay(async (relay) => {
      const result = await runCli(root, ['secret', 'request', 'NEW_KEY', '--relay', relay], {
        ...env(),
        SOPS_AGE_KEY: keys.secret,
        PATH: fakeSops(OLD),
      })

      expect(result.exitCode).not.toBe(0)
      expect(result.stderr).toContain('sops 3.11 or later')
      expect(result.stdout).not.toContain('/channels/')
    })
    expect(read(file)).toBe(before)
  })
})

// sops has its own reading of YAML, and only reading back what it made shows it.
describe('a value written with the whole file', () => {
  const OLD = `case "$1 $2" in "set --help") exit 0 ;; "set "*) exit 1 ;; esac`
  const sopsReads = (file: string) =>
    JSON.parse(
      execFileSync('sops', ['-d', '--output-type', 'json', file], {
        env: { ...process.env, ...env() },
      }).toString(),
    )

  test('is what was given, in a new file and over an old one', async () => {
    const { root, file } = project('one folder up')
    const dir = path.join(root, 'packages/infra/environments/host')
    fs.mkdirSync(dir)
    const nasty = nastySecrets()

    await withSops(fakeSops(OLD), async () => {
      await writeSecrets(root, dir, nasty)
      await writeSecrets(root, path.dirname(file), nasty)
    })

    expect(sopsReads(path.join(dir, 'secrets.yaml'))).toEqual(nasty)
    expect(sopsReads(file)).toEqual({ OLD_KEY: 'old-value', ...nasty })
  })

  test('is read back before the file is replaced, and refused if it differs', async () => {
    const { root, file } = project('one folder up')
    const dir = path.join(root, 'packages/infra/environments/host')
    fs.mkdirSync(dir)
    // A sops that stores something else than it was given.
    const PATH = fakeSops(
      `case "$*" in *" -e "*) sed 's/meant/other/' | ${Bun.which('sops')} "$@"; exit $? ;; esac`,
    )

    await withSops(PATH, () =>
      expect(writeSecrets(root, dir, { NEW_KEY: 'meant', K: 'kept' })).rejects.toThrow(
        'would read NEW_KEY in',
      ),
    )

    expect(fs.readdirSync(dir)).toEqual([])
    expect(recipients(file)).toEqual([keys.public])
  })

  test('is refused when the file to be is not like the one that was read back', async () => {
    const { root } = project('one folder up')
    const dir = path.join(root, 'packages/infra/environments/host')
    fs.mkdirSync(dir)
    // Only the file itself is named to sops by --filename-override.
    const PATH = fakeSops(
      `case "$*" in *--filename-override*) sed 's/meant/another/' | ${Bun.which('sops')} "$@"; exit $? ;; esac`,
    )

    await withSops(PATH, () =>
      expect(writeSecrets(root, dir, { NEW_KEY: 'meant' })).rejects.toThrow('two different files'),
    )

    expect(fs.readdirSync(dir)).toEqual([])
  })

  test('is refused over a file whose MAC does not match, with an older sops too', async () => {
    const { root, file } = project('nowhere')
    fs.writeFileSync(file, encrypted('OLD_KEY: old-value\nTAKEN_OUT: w\n', keys.public))
    fs.writeFileSync(file, read(file).replace(/^TAKEN_OUT:.*\n/m, ''))
    const before = read(file)

    await withSops(fakeSops(OLD), () =>
      expect(writeSecrets(root, path.dirname(file), { NEW_KEY: NEW })).rejects.toThrow(
        'MAC does not match',
      ),
    )

    expect(read(file)).toBe(before)
  })
})

test.skipIf(!SET_ON_STDIN)(
  'a key entry without a field sops writes empty is the same key',
  async () => {
    const { root, file } = project('nowhere')
    const doc = parseYaml(read(file))
    doc.sops.kms = [{ arn: 'x' }]
    fs.writeFileSync(file, stringifyYaml(doc, { lineWidth: 0 }).replace(/- arn: x/, '- { arn: x }'))
    // `sops set`, as it rewrites such an entry.
    const PATH = fakeSops(
      `case "$1$2" in "set--value-stdin") sed -i.bak 's/{ arn: x }/{ arn: x, aws_profile: "" }/' "$3"; exit 0 ;; esac`,
    )

    await withSops(PATH, () => writeSecrets(root, path.dirname(file), { NEW_KEY: NEW }))

    expect(read(file)).toContain('aws_profile')
  },
)

describe('keys named in the environment', () => {
  test('do not replace the rule of a new file', async () => {
    const { root } = project('one folder up', { 'door.ts': MINT })
    const dir = path.join(root, 'packages/infra/environments/host')
    fs.mkdirSync(dir)

    const result = await runCli(root, ['run', 'production', 'door', 'mint'], {
      ...env(),
      SOPS_AGE_RECIPIENTS: other.public,
      TARGET_ENV: 'host',
    })

    expect(result.exitCode).toBe(0)
    expect(recipients(path.join(dir, 'secrets.yaml'))).toEqual([keys.public])
  })

  test('that sops takes all the same are caught in what it wrote', async () => {
    const { root } = project('one folder up')
    const dir = path.join(root, 'packages/infra/environments/host')
    fs.mkdirSync(dir)
    const file = path.join(dir, 'secrets.yaml')
    fs.writeFileSync(file, encrypted('OLD_KEY: old-value\n', keys.public))
    const before = read(file)
    // As a wrapper on PATH might.
    const PATH = fakeSops(
      `case "$*" in *" -e "*) export SOPS_AGE_RECIPIENTS=${other.public} ;; esac`,
    )

    await withSops(PATH, async () => {
      const { encryptToFile } = await import('../engine/secrets')
      await expect(encryptToFile(root, file, { OLD_KEY: 'old-value' })).rejects.toThrow(
        'other keys than',
      )
    })

    expect(read(file)).toBe(before)
  })
})

/** An encrypted file made by a rule with `setting`, so that it keeps some values plain. */
function partly(file: string, setting: string, plain: string): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-write-'))
  dirs.push(dir)
  const rule = path.join(dir, 'rule.yaml')
  fs.writeFileSync(rule, `creation_rules:\n  - age: ${keys.public}\n    ${setting}\n`)
  const args = ['--config', rule, '-e', '--input-type', 'yaml', '--output-type', 'yaml']
  fs.writeFileSync(file, execFileSync('sops', [...args, '/dev/stdin'], { input: plain }))
}

describe('a file that keeps some values plain', () => {
  test('a new key it keeps plain is said to be, and why', async () => {
    const { root, file } = project('nowhere', { 'door.ts': MINT })
    partly(file, 'encrypted_regex: ^OLD', 'OLD_KEY: old-value\nREGION: eu-west\n')

    const result = await runCli(root, ['run', 'production', 'door', 'mint'], env())

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toContain(
      `NEW_KEY is stored unencrypted in ${SECRETS}, because encrypted_regex (^OLD) does not match it`,
    )
    // REGION was plain already, and is not news.
    expect(result.stderr).not.toContain('REGION')
    expect(result.stderr).not.toContain(NEW)
  })

  for (const [sops, script] of [
    ['a current sops', ''],
    ['an older one', `case "$1 $2" in "set --help") exit 0 ;; esac`],
  ] as const) {
    test(`a pattern only sops can read is named as that, with ${sops}`, async () => {
      const { root, file } = project('nowhere')
      partly(file, "encrypted_regex: '(?i)^old'", 'OLD_KEY: old-value\nREGION: eu-west\n')
      const before = read(file)

      await withRelay(async (relay) => {
        const result = await runCli(root, ['secret', 'request', 'NEW_KEY', '--relay', relay], {
          ...env(),
          ...(script && { PATH: fakeSops(script) }),
        })

        expect(result.exitCode).not.toBe(0)
        expect(result.stderr).toContain('zbc cannot read the encrypted_regex')
        expect(result.stderr).not.toContain('lost its encryption')
        expect(result.stdout).not.toContain('/channels/')
      })
      expect(read(file)).toBe(before)
    })
  }
})

test("a new file's rule is judged before anyone is asked for its values", async () => {
  const { root } = project('one folder up')
  fs.writeFileSync(
    path.join(root, '../.sops.yaml'),
    `creation_rules:\n  - age: ${keys.public}\n    encrypted_regex: ^data$\n`,
  )

  await withRelay(async (relay) => {
    const result = await runCli(
      root,
      ['secret', 'request', 'NEW_KEY', '--env', 'host', '--relay', relay],
      env(),
    )

    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('NEW_KEY would be left unencrypted')
    expect(result.stdout).not.toContain('/channels/')
  })
  expect(fs.existsSync(path.join(root, 'packages/infra/environments/host/secrets.yaml'))).toBe(
    false,
  )
})

// Whatever sops answers, and whatever rule it went by: what it wrote is read
// before it takes a file's place.
describe('a sops that exits 0 and writes a value plain', () => {
  const SET = `case "$1$2" in "set--value-stdin") printf 'NEW_KEY: %s\\n' "$(cat)" >> "$3"; exit 0 ;; esac`
  const ENCRYPT = `case "$*" in *" -e "*) cat; printf 'sops:\\n  version: 3\\n'; exit 0 ;; esac`

  test.skipIf(!SET_ON_STDIN)('leaves an encrypted file as it was', async () => {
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

test.skipIf(!SET_ON_STDIN)('a value is never in the arguments of a command', async () => {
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
