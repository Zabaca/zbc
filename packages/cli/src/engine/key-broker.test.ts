import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as age from 'age-encryption'
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import {
  type BrokerConfig,
  configFromEnv,
  createBroker,
  memoryStore,
  parseGithubRules,
} from '../../templates/apps/key-broker/src/broker'
import { nastySecrets, runCli } from '../commands/fixtures'
import {
  DEFAULT_BROKER_URL,
  localKeyNamed,
  ROOT_HELD_BY_BROKER,
  routeRootCallsToBroker,
} from './key-broker'
import {
  loadRunSecrets,
  loadSecrets,
  openSopsFile,
  parseDocumentPath,
  valueAt,
  secretsToEdit,
  writeSecrets,
} from './secrets'

/**
 * The real broker handler behind a local port, the real sops binary, and the
 * CLI's own secrets engine between them. Only the two issuers are stood in
 * for: tokens are signed with keys made here and the broker is handed the
 * matching public sets, where a deployment fetches Cloudflare's and GitHub's.
 */

const TEAM = 'team.example.com'
const AUD = 'a'.repeat(64)
const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com'

type Signer = {
  sign(claims: Record<string, unknown>, issuer: string, audience: string): Promise<string>
}
let access: Signer & { jwks: ReturnType<typeof createLocalJWKSet> }
let github: Signer & { jwks: ReturnType<typeof createLocalJWKSet> }

async function issuer(kid: string) {
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: 'RS256' }
  return {
    jwks: createLocalJWKSet({ keys: [jwk] }),
    sign: (claims: Record<string, unknown>, iss: string, audience: string) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: 'RS256', kid })
        .setIssuer(iss)
        .setAudience(audience)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(privateKey),
  }
}

const person = (email = 'ada@example.com') => access.sign({ email }, `https://${TEAM}`, AUD)
const run = (claims: Record<string, unknown>, audience = 'https://keys.example.com') =>
  github.sign(
    { repository: 'acme/shop', ref: 'refs/heads/main', run_id: '42', ...claims },
    GITHUB_ISSUER,
    audience,
  )

const CONFIG: BrokerConfig = {
  access: { teamDomain: TEAM, aud: AUD },
  github: {
    audience: 'https://keys.example.com',
    allow: [
      {
        claims: { repository: 'acme/shop', ref: 'refs/heads/main' },
        keys: ['production', 'preview'],
      },
      { claims: { repository: 'acme/shop', ref: 'refs/pull/*' }, keys: ['preview'] },
    ],
  },
}

let server: ReturnType<typeof Bun.serve>
let store: ReturnType<typeof memoryStore>
let url: string
const saved: Record<string, string | undefined> = {}
const ENV = [
  'SOPS_AGE_KEY',
  'SOPS_AGE_KEY_FILE',
  'SOPS_AGE_KEY_CMD',
  'ZBC_KEY_BROKER_TOKEN',
  'ACTIONS_ID_TOKEN_REQUEST_URL',
  'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
  'GITHUB_ACTIONS',
]

beforeAll(async () => {
  access = await issuer('access-1')
  github = await issuer('github-1')
})

beforeEach(() => {
  for (const name of ENV) {
    saved[name] = process.env[name]
    delete process.env[name]
  }
  store = memoryStore()
  const broker = createBroker({
    store,
    config: CONFIG,
    jwks: { access: access.jwks, github: github.jwks },
  })
  server = Bun.serve({ port: 0, fetch: (req) => broker.fetch(req) })
  url = `http://localhost:${server.port}`
})

const roots: string[] = []
afterEach(() => {
  server.stop(true)
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
  for (const name of ENV) {
    if (saved[name] === undefined) delete process.env[name]
    else process.env[name] = saved[name]
  }
})
afterAll(() => server?.stop(true))

async function call(route: string, token: string, init: { method?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = token.startsWith('gh:')
    ? { authorization: `Bearer ${token.slice(3)}` }
    : { 'cf-access-jwt-assertion': token }
  const res = await fetch(`${url}${route}`, {
    method: init.method ?? 'GET',
    headers: { ...headers, 'content-type': 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
  return { status: res.status, body: (await res.json()) as Record<string, any> }
}

async function createKey(name: string): Promise<string> {
  const { body } = await call('/keys', await person(), { method: 'POST', body: { name } })
  return body.recipient
}

/** A project whose secrets are encrypted to `recipients` and whose config names the broker. */
function project(recipients: string[], env = 'production'): { root: string; envDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-broker-'))
  roots.push(root)
  const envDir = path.join(root, 'packages/infra/environments', env)
  fs.mkdirSync(envDir, { recursive: true })
  fs.writeFileSync(
    path.join(root, '.sops.yaml'),
    `creation_rules:\n  - age: ${recipients.join(',')}\n`,
  )
  fs.writeFileSync(
    path.join(root, 'zbc.config.ts'),
    `export default { project: 't', environments: ['${env}'], keyBroker: { url: '${url}', audience: 'https://keys.example.com' } }\n`,
  )
  return { root, envDir }
}

/** The wrapped data keys of a file on disk, as the CLI would send them. */
function wrappedOf(envDir: string): Array<{ recipient: string; enc: string }> {
  const doc = parseYaml(fs.readFileSync(path.join(envDir, 'secrets.yaml'), 'utf8'))
  return doc.sops.age.map((entry: { recipient: string; enc: string }) => ({
    recipient: entry.recipient,
    enc: entry.enc,
  }))
}

describe('a key', () => {
  test('is made by a person, once, and only its public half is ever returned', async () => {
    const first = await call('/keys', await person(), {
      method: 'POST',
      body: { name: 'production' },
    })
    expect(first.status).toBe(201)
    expect(first.body.recipient).toMatch(/^age1[a-z0-9]+$/)

    const again = await call('/keys', await person(), {
      method: 'POST',
      body: { name: 'production' },
    })
    // A second project asking for the same name is not handed the first one's key.
    expect(again.status).toBe(409)
    expect(again.body.error).toContain('"production" already exists')
    expect(again.body.recipient).toBeUndefined()

    const listed = await call('/keys', await person())
    expect(JSON.stringify([first.body, again.body, listed.body])).not.toContain('AGE-SECRET-KEY')
    expect(listed.body.keys).toEqual([{ name: 'production', recipient: first.body.recipient }])
  })

  test('is not made by a run', async () => {
    const res = await call('/ci/keys', `gh:${await run({})}`, {
      method: 'POST',
      body: { name: 'x' },
    })
    expect(res.status).toBe(403)
    expect(await store.keyNames()).toEqual([])
  })

  test('has a name a path and a log line can carry', async () => {
    for (const name of ['', 'Has Space', '../up', 'x'.repeat(33)]) {
      const res = await call('/keys', await person(), { method: 'POST', body: { name } })
      expect(res.status).toBe(400)
    }
  })
})

describe('a secrets file encrypted to the broker', () => {
  test('is read by a signed-in person with no age key on the machine', async () => {
    const { root, envDir } = project([await createKey('production')])
    // Writing a new file needs only the recipient.
    await writeSecrets(root, envDir, { TOKEN: 'tok-123', MULTI: 'line one\nline: two' })
    expect(fs.readFileSync(path.join(envDir, 'secrets.yaml'), 'utf8')).not.toContain('tok-123')

    process.env.ZBC_KEY_BROKER_TOKEN = await person('ada@example.com')
    expect(await loadSecrets(envDir)).toEqual({ TOKEN: 'tok-123', MULTI: 'line one\nline: two' })

    const [entry] = await store.readLog(10)
    expect(entry).toMatchObject({ who: 'ada@example.com', action: 'unwrap', key: 'production' })
  })

  test('gains a key through the broker, and is still read afterwards', async () => {
    const { root, envDir } = project([await createKey('production')])
    await writeSecrets(root, envDir, { A: 'first' })
    process.env.ZBC_KEY_BROKER_TOKEN = await person()

    await writeSecrets(root, envDir, { B: 'second' })

    const onDisk = fs.readFileSync(path.join(envDir, 'secrets.yaml'), 'utf8')
    expect(onDisk).not.toContain('first')
    expect(onDisk).not.toContain('second')
    expect(await loadSecrets(envDir)).toEqual({ A: 'first', B: 'second' })
  })

  test('is read by a run GitHub vouches for, on the bypassed path, with nothing stored', async () => {
    const { root, envDir } = project([await createKey('production')])
    await writeSecrets(root, envDir, { TOKEN: 'ci-reads-this' })

    // GitHub's token endpoint, as a runner sees it.
    const asked: string[] = []
    const minted = await run({})
    const githubEndpoint = Bun.serve({
      port: 0,
      fetch(req) {
        asked.push(
          `${new URL(req.url).searchParams.get('audience')} ${req.headers.get('authorization')}`,
        )
        return Response.json({ value: minted })
      },
    })
    try {
      process.env.GITHUB_ACTIONS = 'true'
      process.env.ACTIONS_ID_TOKEN_REQUEST_URL = `http://localhost:${githubEndpoint.port}/token?api-version=2`
      process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = 'runner-token'
      expect(await loadSecrets(envDir)).toEqual({ TOKEN: 'ci-reads-this' })
    } finally {
      githubEndpoint.stop(true)
    }
    expect(asked).toEqual(['https://keys.example.com Bearer runner-token'])
    const [entry] = await store.readLog(10)
    expect(entry?.who).toBe('github:acme/shop@refs/heads/main run 42')
  })

  test('a job with no id-token permission is told so, not sent to a browser', async () => {
    const { root, envDir } = project([await createKey('production')])
    await writeSecrets(root, envDir, { K: 'v' })
    process.env.GITHUB_ACTIONS = 'true'
    await expect(loadSecrets(envDir)).rejects.toThrow('id-token: write')
  })

  test('an age key named in the environment opens it without the broker', async () => {
    const identity = await age.generateIdentity()
    const { root, envDir } = project([
      await createKey('production'),
      await age.identityToRecipient(identity),
    ])
    await writeSecrets(root, envDir, { K: 'offline' })

    server.stop(true) // the broker is down
    process.env.SOPS_AGE_KEY = identity
    expect(localKeyNamed()).toBe(true)
    expect(await loadSecrets(envDir)).toEqual({ K: 'offline' })
  })
})

// The usual rule of a Kubernetes repository, over a flat file of secrets.
const k8sRule = (recipient: string) =>
  `creation_rules:\n  - age: ${recipient}\n    encrypted_regex: ^(data|stringData)$\n`

describe('a write through the broker, wherever .sops.yaml is', () => {
  const read = (envDir: string) => fs.readFileSync(path.join(envDir, 'secrets.yaml'), 'utf8')
  const sealedTo = (envDir: string) => wrappedOf(envDir).map((entry) => entry.recipient)

  /** An encrypted project, then whatever `moved` does to its .sops.yaml. */
  async function written(moved: (root: string) => void) {
    const recipient = await createKey('production')
    const made = project([recipient])
    await writeSecrets(made.root, made.envDir, { OLD: 'old-value' })
    moved(made.root)
    process.env.ZBC_KEY_BROKER_TOKEN = await person()
    return { ...made, recipient }
  }

  for (const [where, moved] of [
    ['gone', (root: string) => fs.rmSync(path.join(root, '.sops.yaml'))],
    [
      'with no rule for the file',
      (root: string) =>
        fs.writeFileSync(
          path.join(root, '.sops.yaml'),
          'creation_rules:\n  - path_regex: nothing-here\n    age: age1nobody\n',
        ),
    ],
  ] as const) {
    test(`keeps the recipients the file has, .sops.yaml ${where}`, async () => {
      const { root, envDir, recipient } = await written(moved)

      await writeSecrets(root, envDir, { NEW: 'new-value' })

      expect(read(envDir)).not.toContain('new-value')
      expect(sealedTo(envDir)).toEqual([recipient])
      expect(await loadSecrets(envDir)).toEqual({ OLD: 'old-value', NEW: 'new-value' })
    })
  }

  test("keeps a file's own recipients, and gives a new one the rule above the project", async () => {
    const offline = await age.identityToRecipient(await age.generateIdentity())
    const recipient = await createKey('production')
    const made = project([recipient])
    await writeSecrets(made.root, made.envDir, { OLD: 'old-value' })
    const root = path.join(made.root, 'deploy')
    fs.mkdirSync(path.join(made.root, '.git'))
    fs.mkdirSync(root)
    for (const entry of ['zbc.config.ts', 'packages']) {
      fs.renameSync(path.join(made.root, entry), path.join(root, entry))
    }
    fs.writeFileSync(
      path.join(made.root, '.sops.yaml'),
      `creation_rules:\n  - age: ${recipient},${offline}\n`,
    )
    const envDir = path.join(root, 'packages/infra/environments/production')
    process.env.ZBC_KEY_BROKER_TOKEN = await person()

    await writeSecrets(root, envDir, { NEW: 'new-value' })

    expect(read(envDir)).not.toContain('new-value')
    expect(sealedTo(envDir)).toEqual([recipient])

    const staging = path.join(root, 'packages/infra/environments/staging')
    fs.mkdirSync(staging)
    await writeSecrets(root, staging, { NEW: 'new-value' })

    expect(read(staging)).not.toContain('new-value')
    expect(sealedTo(staging)).toEqual([recipient, offline])
  })

  for (const [where, move] of [
    ['in the project', false],
    ['above the project', true],
  ] as const) {
    test(`leaves nothing plain under encrypted_regex ${where}`, async () => {
      const recipient = await createKey('production')
      const made = project([recipient])
      await writeSecrets(made.root, made.envDir, { OLD: 'old-value' })
      let root = made.root
      if (move) {
        root = path.join(made.root, 'deploy')
        fs.mkdirSync(path.join(made.root, '.git'))
        fs.mkdirSync(root)
        for (const entry of ['zbc.config.ts', 'packages']) {
          fs.renameSync(path.join(made.root, entry), path.join(root, entry))
        }
      }
      fs.writeFileSync(path.join(made.root, '.sops.yaml'), k8sRule(recipient))
      const envDir = path.join(root, 'packages/infra/environments/production')
      process.env.ZBC_KEY_BROKER_TOKEN = await person()

      await writeSecrets(root, envDir, { NEW: 'new-value' })

      expect(read(envDir)).not.toContain('old-value')
      expect(read(envDir)).not.toContain('new-value')
      expect(await loadSecrets(envDir)).toEqual({ OLD: 'old-value', NEW: 'new-value' })

      // A new file has only the rule to go by, and is refused.
      const staging = path.join(root, 'packages/infra/environments/staging')
      fs.mkdirSync(staging)
      await expect(writeSecrets(root, staging, { NEW: 'new-value' })).rejects.toThrow(
        'NEW would be left unencrypted',
      )
      expect(fs.readdirSync(staging)).toEqual([])
    })
  }

  test('encrypts to the file its own keys, whatever SOPS_AGE_RECIPIENTS names', async () => {
    const { root, envDir, recipient } = await written(() => {})
    const stranger = await age.identityToRecipient(await age.generateIdentity())
    const held = process.env.SOPS_AGE_RECIPIENTS
    process.env.SOPS_AGE_RECIPIENTS = stranger

    try {
      await writeSecrets(root, envDir, { NEW: 'new-value' })
    } finally {
      if (held === undefined) delete process.env.SOPS_AGE_RECIPIENTS
      else process.env.SOPS_AGE_RECIPIENTS = held
    }

    expect(sealedTo(envDir)).toEqual([recipient])
    expect(await loadSecrets(envDir)).toEqual({ OLD: 'old-value', NEW: 'new-value' })
  })

  test('writes every value back as it was meant, however it looks', async () => {
    const { root, envDir } = await written(() => {})
    const nasty = nastySecrets()

    await writeSecrets(root, envDir, nasty)
    // And again, over a file that holds them: a write of another key.
    await writeSecrets(root, envDir, { NEW: 'new-value' })

    expect(await loadSecrets(envDir)).toEqual({ OLD: 'old-value', NEW: 'new-value', ...nasty })
  })

  /** A file sops itself made of `plain`, to the broker's key. */
  async function madeBySops(plain: string, setting = '') {
    const recipient = await createKey('production')
    const made = project([recipient])
    fs.appendFileSync(path.join(made.root, '.sops.yaml'), setting)
    const sops = Bun.spawnSync(
      ['sops', '--config', path.join(made.root, '.sops.yaml'), '-e', '--input-type', 'yaml'].concat(
        '--output-type',
        'yaml',
        '/dev/stdin',
      ),
      { stdin: new TextEncoder().encode(plain), env: process.env },
    )
    const file = path.join(made.envDir, 'secrets.yaml')
    fs.writeFileSync(file, sops.stdout)
    process.env.ZBC_KEY_BROKER_TOKEN = await person()
    return { ...made, file }
  }

  test('keeps the types a file holds, and integers no number holds', async () => {
    const { root, envDir } = await madeBySops(
      'N: 5\nF: 1.5\nB: true\nZ: null\nS: "5"\nBIG: 1234567890123456789\nLIST: [1, "1"]\n',
    )

    await writeSecrets(root, envDir, { NEW: 'new-value' })

    expect(await loadSecrets(envDir)).toEqual({
      N: 5,
      F: 1.5,
      B: true,
      Z: null,
      S: '5',
      BIG: '1234567890123456789',
      LIST: [1, '1'],
      NEW: 'new-value',
    } as any)
    expect(read(envDir)).toMatch(/BIG: ENC\[.*type:int\]/)
  })

  test('says that the comments of a file it writes whole are gone', async () => {
    const { root, envDir } = await madeBySops('# the door key\nK: v\n')
    const warned = spyOn(console, 'warn')

    await writeSecrets(root, envDir, { NEW: 'new-value' })

    expect(warned.mock.calls.flat().join('\n')).toContain('comments')
    warned.mockRestore()
  })

  test('refuses a file whose MAC does not match, as `sops set` does', async () => {
    const { root, envDir, file } = await madeBySops('K: v\nTAKEN_OUT: w\n')
    fs.writeFileSync(file, read(envDir).replace(/^TAKEN_OUT:.*\n/m, ''))
    const before = read(envDir)

    await expect(writeSecrets(root, envDir, { NEW: 'new-value' })).rejects.toThrow(
      'MAC does not match',
    )
    expect(read(envDir)).toBe(before)
  })

  test('is not made from a date an earlier zbc stored, unless it is the one replaced', async () => {
    // Unquoted, as that zbc gave it to sops.
    const { root, envDir } = await madeBySops('SINCE: 2024-06-20\nK: v\n')
    const before = read(envDir)
    const refused =
      'SINCE in packages/infra/environments/production/secrets.yaml is stored as a date'

    await expect(writeSecrets(root, envDir, { NEW: 'new-value' })).rejects.toThrow(refused)
    await expect(secretsToEdit(root, envDir)).rejects.toThrow('with only the broker')
    await expect(loadSecrets(envDir)).rejects.toThrow('with only the broker')
    expect(read(envDir)).toBe(before)

    await writeSecrets(root, envDir, { SINCE: '2024-06-20' })

    expect(await loadSecrets(envDir)).toEqual({ SINCE: '2024-06-20', K: 'v' })
  })

  test('says to quote a long number left unencrypted, which by hand is enough', async () => {
    const { root, envDir, file } = await madeBySops(
      'SECRET_A: a\nID: 1234567890123456789\n',
      '    encrypted_regex: ^SECRET\n',
    )
    const before = read(envDir)

    await expect(writeSecrets(root, envDir, { SECRET_B: 'b' })).rejects.toThrow('in quotes')
    expect(read(envDir)).toBe(before)

    fs.writeFileSync(file, before.replace('ID: 1234567890123456789', 'ID: "1234567890123456789"'))
    await writeSecrets(root, envDir, { SECRET_B: 'b' })

    expect(await loadSecrets(envDir)).toEqual({
      SECRET_A: 'a',
      SECRET_B: 'b',
      ID: '1234567890123456789',
    })
  })

  test('keeps which values the file leaves plain, with no rule to say', async () => {
    const recipient = await createKey('production')
    const { root, envDir } = project([recipient])
    fs.writeFileSync(
      path.join(root, '.sops.yaml'),
      `creation_rules:\n  - age: ${recipient}\n    encrypted_regex: ^SECRET\n`,
    )
    // Made by sops itself: a partly plain file is the project's to make.
    const made = Bun.spawnSync(
      ['sops', '--config', path.join(root, '.sops.yaml'), '-e', '--input-type', 'yaml'].concat(
        '--output-type',
        'yaml',
        '/dev/stdin',
      ),
      { stdin: new TextEncoder().encode('SECRET_A: hidden\nREGION: eu-west\n'), env: process.env },
    )
    fs.writeFileSync(path.join(envDir, 'secrets.yaml'), made.stdout)
    fs.rmSync(path.join(root, '.sops.yaml'))
    process.env.ZBC_KEY_BROKER_TOKEN = await person()

    await writeSecrets(root, envDir, { SECRET_B: 'also-hidden' })

    expect(read(envDir)).not.toContain('also-hidden')
    expect(read(envDir)).not.toContain('SECRET_A: hidden')
    expect(read(envDir)).toContain('REGION: eu-west')
  })

  test('stops, the file as it was, when it has keys this cannot keep', async () => {
    const { root, envDir } = await written((dir) => fs.rmSync(path.join(dir, '.sops.yaml')))
    const file = path.join(envDir, 'secrets.yaml')
    fs.writeFileSync(
      file,
      stringifyYaml({
        ...parseYaml(read(envDir)),
        sops: { ...parseYaml(read(envDir)).sops, kms: [{ arn: 'arn:aws:kms:x' }] },
      }),
    )
    const before = read(envDir)

    await expect(writeSecrets(root, envDir, { NEW: 'new-value' })).rejects.toThrow(
      'encrypted with keys zbc cannot write it back to',
    )

    expect(read(envDir)).toBe(before)
    expect(fs.readdirSync(envDir)).toEqual(['secrets.yaml'])
  })
})

describe('what a run may open', () => {
  async function files() {
    const production = project([await createKey('production')], 'production')
    await writeSecrets(production.root, production.envDir, { K: 'prod' })
    const preview = project([await createKey('preview')], 'preview')
    await writeSecrets(preview.root, preview.envDir, { K: 'prev' })
    return { production: wrappedOf(production.envDir), preview: wrappedOf(preview.envDir) }
  }

  test('a pull request run opens preview and is refused production, by name', async () => {
    const wrapped = await files()
    const pr = `gh:${await run({ ref: 'refs/pull/7/merge' })}`

    expect(
      (await call('/ci/unwrap', pr, { method: 'POST', body: { wrapped: wrapped.preview } })).status,
    ).toBe(200)

    const refused = await call('/ci/unwrap', pr, {
      method: 'POST',
      body: { wrapped: wrapped.production },
    })
    expect(refused.status).toBe(403)
    expect(refused.body.error).toContain('"production"')
    expect((await store.readLog(1))[0]).toMatchObject({ action: 'refused', key: 'production' })

    const keys = await call('/ci/keys', pr)
    expect(keys.body.keys.map((k: { name: string }) => k.name)).toEqual(['preview'])
  })

  test('a run on main opens both', async () => {
    const wrapped = await files()
    const main = `gh:${await run({})}`
    for (const w of [wrapped.production, wrapped.preview]) {
      expect(
        (await call('/ci/unwrap', main, { method: 'POST', body: { wrapped: w } })).status,
      ).toBe(200)
    }
  })

  test("another repository's run is refused, though GitHub signed it", async () => {
    const wrapped = await files()
    const other = `gh:${await run({ repository: 'someone/else' })}`
    const res = await call('/ci/unwrap', other, {
      method: 'POST',
      body: { wrapped: wrapped.preview },
    })
    expect(res.status).toBe(403)
    expect(res.body.error).toContain('no rule admits')
  })

  test('a token minted for another audience is refused', async () => {
    const wrapped = await files()
    const elsewhere = `gh:${await run({}, 'https://another.example.com')}`
    const res = await call('/ci/unwrap', elsewhere, {
      method: 'POST',
      body: { wrapped: wrapped.preview },
    })
    expect(res.status).toBe(401)
  })
})

describe('who is admitted at all', () => {
  test('nobody without a credential, and nothing but the name is said to them', async () => {
    await createKey('production')
    const res = await fetch(`${url}/keys`)
    expect(res.status).toBe(401)
    expect(await (await fetch(`${url}/`)).text()).toBe('zbc key broker\n')
  })

  test('an assertion signed by somebody else, or for another application', async () => {
    const stranger = await issuer('access-1')
    const forged = await stranger.sign({ email: 'ada@example.com' }, `https://${TEAM}`, AUD)
    expect((await call('/keys', forged)).status).toBe(401)

    const otherApp = await access.sign(
      { email: 'ada@example.com' },
      `https://${TEAM}`,
      'b'.repeat(64),
    )
    expect((await call('/keys', otherApp)).status).toBe(401)
  })

  test('a service token is not a person', async () => {
    const service = await access.sign({ common_name: 'abc.access' }, `https://${TEAM}`, AUD)
    const res = await call('/keys', service)
    expect(res.status).toBe(403)
  })

  test('the log is read by a person only', async () => {
    expect((await call('/log', await person())).status).toBe(200)
    expect((await call('/ci/log', `gh:${await run({})}`)).status).toBe(403)
  })
})

describe('its storage, taken back', () => {
  test('a restore returns to a bookmark, and hands back the way to undo it', async () => {
    const first = await createKey('zbc-production')
    const { body: mark } = await call('/bookmark', await person())
    await createKey('mistake')

    const done = await call('/restore', await person(), {
      method: 'POST',
      body: { bookmark: mark.bookmark },
    })
    expect(done.status).toBe(200)
    expect(done.body.entry.action).toBe('restore')
    expect(done.body.entry.detail).toContain(done.body.undo)
    expect((await call('/keys', await person())).body.keys).toEqual([
      { name: 'zbc-production', recipient: first },
    ])

    await call('/restore', await person(), { method: 'POST', body: { bookmark: done.body.undo } })
    expect((await call('/keys', await person())).body.keys.map((k: any) => k.name)).toEqual([
      'mistake',
      'zbc-production',
    ])
  })

  test('a creation is logged with the point it can be restored to', async () => {
    await createKey('zbc-production')
    const [entry] = await store.readLog(1)
    expect(entry?.bookmark).toBeString()
  })

  test('is not done by a run, and not to a time that has not happened or to both at once', async () => {
    await createKey('zbc-production')
    const { body: mark } = await call('/bookmark', await person())
    const asRun = `gh:${await run({})}`
    expect(
      (await call('/ci/restore', asRun, { method: 'POST', body: { bookmark: mark.bookmark } }))
        .status,
    ).toBe(403)
    expect((await call('/ci/bookmark', asRun)).status).toBe(403)
    for (const body of [
      {},
      { at: '2999-01-01T00:00:00Z' },
      { at: 'yesterday' },
      { bookmark: '' },
      { bookmark: mark.bookmark, at: '2020-01-01T00:00:00Z' },
      { bookmark: 'no-such-point' },
    ]) {
      expect((await call('/restore', await person(), { method: 'POST', body })).status).toBe(400)
    }
    expect(await store.keyNames()).toEqual(['zbc-production'])
  })
})

describe('what it will unwrap', () => {
  test('says how many recipients of the file are not its own, so a file only it can open is seen', async () => {
    const ours = await createKey('production')
    const alone = project([ours])
    await writeSecrets(alone.root, alone.envDir, { K: 'v' })
    const onlyOurs = await call('/unwrap', await person(), {
      method: 'POST',
      body: { wrapped: wrappedOf(alone.envDir) },
    })
    expect(onlyOurs.body.outside).toBe(0)

    const offline = await age.identityToRecipient(await age.generateIdentity())
    const backed = project([ours, offline])
    await writeSecrets(backed.root, backed.envDir, { K: 'v' })
    const withOffline = await call('/unwrap', await person(), {
      method: 'POST',
      body: { wrapped: wrappedOf(backed.envDir) },
    })
    expect(withOffline.body.outside).toBe(1)
  })

  test('a data key, and not whatever else was encrypted to its recipient', async () => {
    const recipient = await createKey('production')
    const encrypter = new age.Encrypter()
    encrypter.addRecipient(recipient)
    const letter = age.armor.encode(await encrypter.encrypt('a private letter, not a 32-byte key'))

    const res = await call('/unwrap', await person(), {
      method: 'POST',
      body: { wrapped: [{ recipient, enc: letter }] },
    })
    expect(res.status).toBe(422)
  })

  test('a file it is no recipient of is named as that', async () => {
    await createKey('production')
    const encrypter = new age.Encrypter()
    const stranger = await age.identityToRecipient(await age.generateIdentity())
    encrypter.addRecipient(stranger)
    const foreign = age.armor.encode(await encrypter.encrypt(new Uint8Array(32)))

    const res = await call('/unwrap', await person(), {
      method: 'POST',
      body: { wrapped: [{ recipient: stranger, enc: foreign }] },
    })
    expect(res.status).toBe(404)
    expect(res.body.error).toContain('no key held here is a recipient')
    expect((await store.readLog(5)).map((e) => e.action)).toContain('refused')
  })

  test('a copy sent under a recipient it was not encrypted to opens nothing', async () => {
    const production = await createKey('production')
    const preview = project([await createKey('preview')], 'preview')
    await writeSecrets(preview.root, preview.envDir, { K: 'prev' })
    const [copy] = wrappedOf(preview.envDir)

    // A run that may use `preview` cannot have the production key tried on its behalf,
    // and naming production's recipient on preview's copy opens nothing either.
    const pr = `gh:${await run({ ref: 'refs/pull/7/merge' })}`
    const asProduction = await call('/ci/unwrap', pr, {
      method: 'POST',
      body: { wrapped: [{ recipient: production, enc: copy?.enc }] },
    })
    expect(asProduction.status).toBe(403)

    const person1 = await call('/unwrap', await person(), {
      method: 'POST',
      body: { wrapped: [{ recipient: production, enc: copy?.enc }] },
    })
    expect(person1.status).toBe(422)
  })

  test('a body that is not a list of wrapped keys is refused', async () => {
    for (const body of [
      {},
      { wrapped: [] },
      { wrapped: 'x' },
      { wrapped: [1] },
      { wrapped: ['x'] },
    ]) {
      expect((await call('/unwrap', await person(), { method: 'POST', body })).status).toBe(400)
    }
  })
})

const ok = (result: unknown) => Response.json({ success: true, result })
/** A call to Cloudflare as `cf()` in the cloudflare-api library makes it. */
const cloudflare = (token: string, route: string, init: RequestInit = {}) =>
  fetch(`https://api.cloudflare.com/client/v4${route}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  })
const no = (status: number, message: string) =>
  Response.json({ success: false, errors: [{ code: 1000, message }], result: null }, { status })

/** Cloudflare's API as far as a root token is used on it: one account's tokens, and zones. */
function cloudflareAccount(root = 'root-value') {
  const tokens = new Map<string, { name: string }>()
  const calls: string[] = []
  const api = async (input: string, init?: RequestInit): Promise<Response> => {
    const asked = new URL(input)
    const route = asked.pathname.replace('/client/v4', '') + asked.search
    const method = init?.method ?? 'GET'
    calls.push(`${method} ${route}`)
    if (new Headers(init?.headers).get('authorization') !== `Bearer ${root}`) {
      return no(401, 'Invalid API Token')
    }
    if (method === 'GET' && route === '/zones?name=example.com') return ok([{ id: 'zone-1' }])
    if (method === 'GET' && route === '/accounts/acct/tokens/verify') return ok({ id: 'r00t' })
    if (method === 'GET' && route === '/accounts/acct/tokens?per_page=500') {
      return ok([...tokens].map(([id, token]) => ({ id, ...token })))
    }
    if (method === 'POST' && route === '/accounts/acct/tokens') {
      const id = `token-${tokens.size + 1}`
      tokens.set(id, JSON.parse(String(init?.body)))
      return ok({ id, value: `value-of-${id}` })
    }
    const id = route.replace('/accounts/acct/tokens/', '')
    if (method === 'DELETE' && tokens.delete(id)) return ok({ id })
    return no(404, 'no such token')
  }
  return { api, tokens, calls }
}

describe('the root token, held by the broker', () => {
  let account: ReturnType<typeof cloudflareAccount>
  let undo: (() => void) | undefined
  afterEach(() => {
    undo?.()
    undo = undefined
  })

  /** The broker again, this time holding a root token and minting for main's run. */
  function holding(root = 'root-value') {
    server.stop(true)
    account = cloudflareAccount()
    const broker = createBroker({
      store,
      config: {
        ...CONFIG,
        github: {
          audience: 'https://keys.example.com',
          allow: [
            {
              claims: { repository: 'acme/shop', ref: 'refs/heads/main' },
              keys: ['production'],
              rootToken: true,
            },
            { claims: { repository: 'acme/shop', ref: 'refs/pull/*' }, keys: ['preview'] },
          ],
        },
        rootToken: { accountId: 'acct', token: root },
      },
      jwks: { access: access.jwks, github: github.jwks },
      fetch: account.api,
    })
    server = Bun.serve({ port: 0, fetch: (req) => broker.fetch(req) })
    url = `http://localhost:${server.port}`
  }

  const mint = { name: 'deploy', policies: [{ effect: 'allow' }] }

  test('mints a token for a person, who is answered as Cloudflare answered', async () => {
    holding()
    const made = await call('/cloudflare/accounts/acct/tokens', await person(), {
      method: 'POST',
      body: mint,
    })
    expect(made.status).toBe(200)
    expect(made.body).toEqual({
      success: true,
      result: { id: 'token-1', value: 'value-of-token-1' },
    })
    expect(account.tokens.get('token-1')).toEqual(mint)
    const listed = await call('/cloudflare/accounts/acct/tokens?per_page=500', await person())
    expect(listed.body.result).toEqual([{ id: 'token-1', ...mint }])
    const gone = await call('/cloudflare/accounts/acct/tokens/nope', await person(), {
      method: 'DELETE',
    })
    expect(gone.status).toBe(404)
    expect(gone.body.errors[0].message).toBe('no such token')
    // What changed a token is a line, what read one is not, and no value is kept.
    const log = await store.readLog(10)
    expect(log.map((entry) => `${entry.action} ${entry.detail}`)).toEqual([
      'root-token DELETE /accounts/acct/tokens/nope: 404',
      'root-token POST /accounts/acct/tokens: 200',
    ])
    expect(JSON.stringify(log)).not.toContain('value-of')
  })

  test('mints for a run only when its rule says so', async () => {
    holding()
    const main = await call('/ci/cloudflare/accounts/acct/tokens', `gh:${await run({})}`, {
      method: 'POST',
      body: mint,
    })
    expect(main.status).toBe(200)
    const pull = await call(
      '/ci/cloudflare/accounts/acct/tokens',
      `gh:${await run({ ref: 'refs/pull/7/merge' })}`,
      { method: 'POST', body: mint },
    )
    expect(pull.status).toBe(403)
    expect(pull.body.error).toContain('no rule mints tokens')
    expect(account.tokens.size).toBe(1)
  })

  test('makes the token calls of its own account and a zone lookup, and no other', async () => {
    holding()
    const who = await person()
    expect((await call('/cloudflare/zones?name=example.com', who)).body.result).toEqual([
      { id: 'zone-1' },
    ])
    for (const [method, route] of [
      ['GET', '/cloudflare/accounts/other/tokens'],
      ['GET', '/cloudflare/accounts/acct/workers/scripts'],
      ['GET', '/cloudflare/accounts/acct/tokensandmore'],
      ['DELETE', '/cloudflare/zones/zone-1'],
      ['GET', '/cloudflare/user/tokens/verify'],
    ] as const) {
      const refused = await call(route, who, { method })
      expect(`${route} ${refused.status}`).toBe(`${route} 403`)
      expect(refused.body.error).toContain('not a call made with the root token')
    }
    expect(account.calls).toEqual(['GET /zones?name=example.com'])
  })

  test('changes any token but the root itself, whose new value it would be answering with', async () => {
    holding()
    const who = await person()
    for (const [method, route] of [
      ['PUT', '/cloudflare/accounts/acct/tokens/r00t/value'],
      ['PUT', '/cloudflare/accounts/acct/tokens/R00T/value'],
      ['PUT', '/cloudflare/accounts/acct/tokens/r00t'],
      ['DELETE', '/cloudflare/accounts/acct/tokens/r00t'],
      ['POST', '/cloudflare/accounts/acct/tokens/r00t/anything'],
    ] as const) {
      const refused = await call(route, who, { method, body: {} })
      expect(`${method} ${route} ${refused.status}`).toBe(`${method} ${route} 403`)
      expect(refused.body.error).toContain('would change the root token itself')
    }
    // Nothing but the question of which token the root is reached Cloudflare, once.
    expect(account.calls).toEqual(['GET /accounts/acct/tokens/verify'])
    // Reading it shows its policies and no value, and another token is still changed.
    expect((await call('/cloudflare/accounts/acct/tokens/r00t', who)).status).toBe(404)
    expect(
      (await call('/cloudflare/accounts/acct/tokens/other', who, { method: 'DELETE' })).status,
    ).toBe(404)
    expect(account.calls.slice(1)).toEqual([
      'GET /accounts/acct/tokens/r00t',
      'DELETE /accounts/acct/tokens/other',
    ])
  })

  test('when Cloudflare will not say which token the root is, none is changed', async () => {
    holding('revoked')
    const refused = await call('/cloudflare/accounts/acct/tokens/any', await person(), {
      method: 'DELETE',
    })
    expect(refused.status).toBe(502)
    expect(refused.body.error).toContain('no token is changed')
    expect(account.calls).toEqual(['GET /accounts/acct/tokens/verify'])
  })

  test('a path that is not plainly a token path is not sent on', async () => {
    holding()
    const who = await person()
    for (const route of [
      '/cloudflare/accounts/acct/tokens/..%2F..%2Fworkers%2Fscripts',
      '/cloudflare/accounts/acct/tokens/a%2Fb',
      '/cloudflare/accounts/acct/tokens//x',
      '/cloudflare/accounts/acct/tokens/a.b',
      '/cloudflare/zones/zone-1',
    ]) {
      const refused = await call(route, who)
      expect(`${route} ${refused.status}`).toBe(`${route} 403`)
    }
    expect(account.calls).toEqual([])
  })

  test('a broker that holds none says so', async () => {
    const none = await call('/cloudflare/accounts/acct/tokens', await person())
    expect(none.status).toBe(501)
  })

  /** A project on this broker whose config names the root token. */
  async function minting(): Promise<string> {
    const { root, envDir } = project([await createKey('production')])
    fs.writeFileSync(
      path.join(root, 'zbc.config.ts'),
      `export default { project: 't', environments: ['production'], keyBroker: { url: '${url}', rootToken: 'CLOUDFLARE_ROOT_TOKEN' } }\n`,
    )
    await writeSecrets(root, envDir, { OTHER: 'kept' })
    process.env.ZBC_KEY_BROKER_TOKEN = await person()
    return envDir
  }
  test('a module that mints with the secret has the broker make the call', async () => {
    holding()
    const envDir = await minting()
    const secrets = await loadRunSecrets(envDir)
    undo = routeRootCallsToBroker({ url })
    expect(secrets).toEqual({ OTHER: 'kept', CLOUDFLARE_ROOT_TOKEN: ROOT_HELD_BY_BROKER })

    // As `cf()` in the cloudflare-api library calls it.
    const made = await cloudflare(
      secrets.CLOUDFLARE_ROOT_TOKEN as string,
      '/accounts/acct/tokens',
      {
        method: 'POST',
        body: JSON.stringify(mint),
      },
    )
    expect(await made.json()).toEqual({
      success: true,
      result: { id: 'token-1', value: 'value-of-token-1' },
    })
    expect(account.tokens.get('token-1')).toEqual(mint)

    // What the broker will not do comes back as a refusal Cloudflare could have written.
    const refused = await cloudflare(ROOT_HELD_BY_BROKER, '/accounts/acct/workers/scripts')
    expect(refused.status).toBe(403)
    const body = (await refused.json()) as { success: boolean; errors: Array<{ message: string }> }
    expect(body.success).toBe(false)
    expect(body.errors[0]?.message).toContain('not a call made with the root token')
  })

  test('a call with any other token goes to Cloudflare untouched', async () => {
    holding()
    await loadRunSecrets(await minting())
    undo = routeRootCallsToBroker({ url })
    const seen: string[] = []
    const routed = globalThis.fetch
    undo()
    const real = globalThis.fetch
    globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0]) => {
      seen.push(String(input))
      return ok([])
    }, real) as typeof fetch
    try {
      undo = routeRootCallsToBroker({ url })
      await cloudflare('a-scoped-token', '/accounts/acct/tokens/verify')
      expect(seen).toEqual(['https://api.cloudflare.com/client/v4/accounts/acct/tokens/verify'])
      expect(account.calls).toEqual([])
      expect(routed).not.toBe(real)
    } finally {
      undo?.()
      undo = undefined
      globalThis.fetch = real
    }
  })

  test('a root in the environment is used as it always was, and nothing is routed', async () => {
    holding()
    const envDir = await minting()
    const before = globalThis.fetch
    const secrets = await loadRunSecrets(envDir, {
      ...process.env,
      CLOUDFLARE_ROOT_TOKEN: 'by-hand',
    })
    expect(secrets.CLOUDFLARE_ROOT_TOKEN).toBe('by-hand')
    expect(globalThis.fetch).toBe(before)
  })

  test('zbc plan reads through it, signed in with cloudflared before the hold', async () => {
    holding()
    const envDir = await minting()
    const root = path.resolve(envDir, '../../../..')
    fs.writeFileSync(
      path.join(envDir, 'zones.ts'),
      `import { fakeModule } from '${path.join(import.meta.dir, 'fixtures.ts')}'
       export default fakeModule('zones-module', {
         plan: async (_c, ctx) => {
           const res = await fetch('https://api.cloudflare.com/client/v4/zones?name=example.com', {
             headers: { Authorization: 'Bearer ' + ctx.secret('CLOUDFLARE_ROOT_TOKEN') },
           })
           const body = await res.json()
           return { steps: [{ action: 'keep', what: body.result?.[0]?.id ?? body.errors[0].message }] }
         },
       }).instance({ name: 'zones', config: {} })
      `,
    )
    const bin = path.join(root, 'bin')
    fs.mkdirSync(bin)
    const token = process.env.ZBC_KEY_BROKER_TOKEN
    delete process.env.ZBC_KEY_BROKER_TOKEN
    fs.writeFileSync(path.join(bin, 'cloudflared'), `#!/bin/sh\necho ${token}\n`, { mode: 0o755 })

    const result = await runCli(root, ['plan', 'production'], {
      PATH: `${bin}:${process.env.PATH}`,
    })

    expect(result.stdout).toContain('= keep      zone-1')
    expect(result.exitCode).toBe(0)
    expect(result.stdout + result.stderr).not.toContain(token)
  })

  describe('and not asked, because an age key is named', () => {
    const HELD = 'Secret "CLOUDFLARE_ROOT_TOKEN" is held by the Key Broker (keyBroker.rootToken)'
    const MISSING = "is missing from this environment's secrets.yaml"

    const ROOT = 'CLOUDFLARE_ROOT_TOKEN'
    const required = (key: string, opts = '') => `ctx.secret('${key}'${opts}); return { steps: [] }`
    /** How a module reads it when it can go on without: the record itself. */
    const OPTIONAL = `
      const got = ctx.secrets['${ROOT}']?.trim()
      const seen = JSON.stringify({ got: got ?? null, has: '${ROOT}' in ctx.secrets, keys: Object.keys(ctx.secrets) })
      console.log(seen)
      return { steps: [{ action: 'keep', what: seen }] }`

    /**
     * A project an age key opens too, whose one instance does `body` in a plan,
     * an apply, a destroy and an action.
     */
    async function offline(body: string, rootToken = true) {
      holding()
      const identity = await age.generateIdentity()
      const { root, envDir } = project([
        await createKey('production'),
        await age.identityToRecipient(identity),
      ])
      if (rootToken) {
        fs.writeFileSync(
          path.join(root, 'zbc.config.ts'),
          `export default { project: 't', environments: ['production'], keyBroker: { url: '${url}', rootToken: '${ROOT}' } }\n`,
        )
      }
      await writeSecrets(root, envDir, { OTHER: 'kept' })
      fs.writeFileSync(
        path.join(envDir, 'zones.ts'),
        `import { fakeModule } from '${path.join(import.meta.dir, 'fixtures.ts')}'
         const read = async (_c, ctx) => { ${body} }
         const actions = { mint: { description: 'mint', run: read } }
         export default fakeModule('zones-module', { plan: read, apply: read, destroy: read, actions, anyOutputs: true }).instance({ name: 'zones', config: {} })
        `,
      )
      return { root, env: { SOPS_AGE_KEY: identity } }
    }
    const said = async (root: string, args: string[], env: Record<string, string>) => {
      const result = await runCli(root, args, env)
      expect(result.exitCode).not.toBe(0)
      return result.stdout + result.stderr
    }
    const RUNS = [
      ['plan', 'production'],
      ['apply', 'production'],
      ['destroy', 'production'],
      ['run', 'production', 'zones', 'mint'],
    ]
    const WHY = `which was not asked because SOPS_AGE_KEY is set. Unset it and run again, or set ${ROOT} in the environment.`

    test('every run of a module that requires it says who holds it and what to do', async () => {
      const { root, env } = await offline(required(ROOT))

      for (const args of RUNS) {
        const output = await said(root, args, env)
        expect(output).toContain(`${HELD}, ${WHY}`)
        expect(output).not.toContain(`Secret "${ROOT}" ${MISSING}`)
      }
    })

    test('a module that names the field it is for keeps the field', async () => {
      const { root, env } = await offline(required(ROOT, ", { field: 'apiToken' }"))

      expect(await said(root, ['apply', 'production'], env)).toContain(
        `apiToken needs secret "${ROOT}", which is held by the Key Broker (keyBroker.rootToken), ${WHY}`,
      )
    })

    test('one that can go without reads undefined, as for any key not there', async () => {
      const { root, env } = await offline(OPTIONAL)

      for (const args of RUNS) {
        const result = await runCli(root, args, env)
        expect(result.exitCode).toBe(0)
        expect(result.stdout).toContain('{"got":null,"has":false,"keys":["OTHER"]}')
      }
    })

    test('secret get and exec say the broker never hands it out', async () => {
      const { root, env } = await offline(required(ROOT))

      for (const args of [
        ['secret', 'get', 'production', 'CLOUDFLARE_ROOT_TOKEN'],
        ['secret', 'exec', 'production', '--only', 'CLOUDFLARE_ROOT_TOKEN', '--', 'true'],
      ]) {
        expect(await said(root, args, env)).toContain(`${HELD}, which never hands it out.`)
      }
      // And it is no key of the file: the rest is passed on as it was.
      const all = await runCli(root, ['secret', 'exec', 'production', '--', 'env'], env)
      expect(all.exitCode).toBe(0)
      expect(all.stdout).toContain('OTHER=kept')
      expect(all.stdout).not.toContain('CLOUDFLARE_ROOT_TOKEN=')
    })

    test('a key the broker does not hold still reads as missing', async () => {
      const { root, env } = await offline(required('NOT_THERE'))

      expect(await said(root, ['plan', 'production'], env)).toContain(
        `Secret "NOT_THERE" ${MISSING}`,
      )
    })

    test('and so does the root where the project names no broker token', async () => {
      const { root, env } = await offline(required(ROOT), false)
      for (const args of [
        ['plan', 'production'],
        ['secret', 'get', 'production', 'CLOUDFLARE_ROOT_TOKEN'],
      ]) {
        expect(await said(root, args, env)).toContain(`Secret "CLOUDFLARE_ROOT_TOKEN" ${MISSING}`)
      }
    })
  })

  test('a project that names no root token is handed none', async () => {
    holding()
    const { root, envDir } = project([await createKey('production')])
    await writeSecrets(root, envDir, { OTHER: 'kept' })
    process.env.ZBC_KEY_BROKER_TOKEN = await person()
    const before = globalThis.fetch
    expect(await loadRunSecrets(envDir)).toEqual({ OTHER: 'kept' })
    expect(globalThis.fetch).toBe(before)
  })
})

describe('the rules a deployment declares', () => {
  test('the root token needs its account, and a rule says whose tokens it mints', () => {
    expect(() => configFromEnv({ CLOUDFLARE_ROOT_TOKEN: 't' })).toThrow('CLOUDFLARE_ACCOUNT_ID')
    expect(
      configFromEnv({ CLOUDFLARE_ROOT_TOKEN: 't', CLOUDFLARE_ACCOUNT_ID: 'a' }).rootToken,
    ).toEqual({ accountId: 'a', token: 't' })
    const rule = { claims: { repository: 'acme/shop' }, keys: ['production'] }
    expect(parseGithubRules(JSON.stringify([{ ...rule, rootToken: true }]))[0]?.rootToken).toBe(
      true,
    )
    expect(parseGithubRules(JSON.stringify([rule]))[0]?.rootToken).toBeUndefined()
    expect(() => parseGithubRules(JSON.stringify([{ ...rule, rootToken: 'yes' }]))).toThrow(
      'true or false',
    )
  })

  test('a rule that pins no repository is refused: GitHub signs for everybody', () => {
    expect(() =>
      parseGithubRules('[{"claims":{"ref":"refs/heads/main"},"keys":["production"]}]'),
    ).toThrow('must name a repository or an owner exactly')
    expect(() =>
      parseGithubRules('[{"claims":{"repository":"acme/*"},"keys":["production"]}]'),
    ).toThrow('must name a repository or an owner exactly')
    expect(
      parseGithubRules('[{"claims":{"repository_owner":"acme"},"keys":["preview"]}]'),
    ).toHaveLength(1)
  })

  test('half of a pair is an error, and neither is a broker that admits nobody', () => {
    expect(() => configFromEnv({ ACCESS_AUD: AUD })).toThrow('set together')
    expect(() => configFromEnv({ GITHUB_AUDIENCE: 'x' })).toThrow('set together')
    expect(configFromEnv({})).toEqual({})
    expect(
      configFromEnv({ ACCESS_TEAM_DOMAIN: `https://${TEAM}/`, ACCESS_AUD: AUD }).access,
    ).toEqual({
      teamDomain: TEAM,
      aud: AUD,
    })
  })
})

describe('zbc secret open: a sops file in a directory that is no zbc project', () => {
  const PLAIN = {
    TOKEN: 'tok-made-up',
    db: { password: 'pw-made-up', port: 5432 },
    hosts: ['one.example.com', 'two.example.com'],
  }
  const savedHome: Record<string, string | undefined> = {}
  let emptyHome: string

  beforeEach(() => {
    // Nothing on this machine may open the file: no ~/.ssh, no default keys.txt.
    emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-open-home-'))
    roots.push(emptyHome)
    for (const name of ['HOME', 'XDG_CONFIG_HOME']) {
      savedHome[name] = process.env[name]
      process.env[name] = emptyHome
    }
  })
  afterEach(() => {
    for (const name of ['HOME', 'XDG_CONFIG_HOME']) {
      if (savedHome[name] === undefined) delete process.env[name]
      else process.env[name] = savedHome[name]
    }
  })

  /** A file in a bare temp directory, encrypted to the recipients given. */
  async function loose(recipients: string[], format: 'yaml' | 'json' = 'yaml'): Promise<string> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-open-file-'))
    roots.push(dir)
    fs.writeFileSync(
      path.join(dir, '.sops.yaml'),
      `creation_rules:\n  - age: ${recipients.join(',')}\n`,
    )
    const file = path.join(dir, format === 'json' ? 'secrets.json' : 'secrets.yaml')
    const proc = Bun.spawnSync(
      [
        'sops',
        '--config',
        path.join(dir, '.sops.yaml'),
        '--filename-override',
        file,
        '-e',
        '--input-type',
        'json',
        '--output-type',
        format,
        '/dev/stdin',
      ],
      { stdin: new TextEncoder().encode(JSON.stringify(PLAIN)), stderr: 'pipe' },
    )
    expect(proc.exitCode).toBe(0)
    fs.writeFileSync(file, proc.stdout)
    return file
  }

  const cliEnv = async () => ({
    ZBC_KEY_BROKER_TOKEN: await person(),
    HOME: emptyHome,
    XDG_CONFIG_HOME: emptyHome,
  })

  test('is opened through the broker given, with no age key on the machine', async () => {
    const file = await loose([await createKey('production')])
    process.env.ZBC_KEY_BROKER_TOKEN = await person('ada@example.com')

    const opened = await openSopsFile(file, { broker: url })

    expect(opened.via).toBe('key broker')
    expect(opened.document).toEqual(PLAIN)
    const [entry] = await store.readLog(10)
    expect(entry).toMatchObject({ who: 'ada@example.com', action: 'unwrap', key: 'production' })
  })

  test('is opened by a local age key without asking the broker', async () => {
    const identity = await age.generateIdentity()
    const file = await loose([
      await createKey('production'),
      await age.identityToRecipient(identity),
    ])
    process.env.SOPS_AGE_KEY = identity
    server.stop(true) // the broker is down

    const opened = await openSopsFile(file, { broker: url })

    expect(opened.via).toBe('local key')
    expect(opened.document).toEqual(PLAIN)
  })

  test('a key in the default keys.txt is used before the broker', async () => {
    const identity = await age.generateIdentity()
    const file = await loose([
      await createKey('production'),
      await age.identityToRecipient(identity),
    ])
    const keysDir = path.join(emptyHome, 'sops/age')
    fs.mkdirSync(keysDir, { recursive: true })
    fs.writeFileSync(path.join(keysDir, 'keys.txt'), `${identity}\n`)
    server.stop(true)

    expect((await openSopsFile(file, { broker: url })).via).toBe('local key')
  })

  test('a key named in the environment that does not open it is not replaced by a sign-in', async () => {
    const file = await loose([await createKey('production')])
    process.env.SOPS_AGE_KEY = await age.generateIdentity() // not a recipient
    process.env.ZBC_KEY_BROKER_TOKEN = await person()

    await expect(openSopsFile(file, { broker: url })).rejects.toThrow(
      'unset SOPS_AGE_KEY, SOPS_AGE_KEY_FILE and SOPS_AGE_KEY_CMD to open it through the broker',
    )
    expect((await store.readLog(10)).map((entry) => entry.action)).toEqual(['create-key'])
  })

  test("the nearest zbc.config.ts's broker is used when none is given", async () => {
    const { root, envDir } = project([await createKey('production')])
    await writeSecrets(root, envDir, { K: 'configured' })
    process.env.ZBC_KEY_BROKER_TOKEN = await person()

    const opened = await openSopsFile(path.join(envDir, 'secrets.yaml'))

    expect(opened.document).toEqual({ K: 'configured' })
  })

  test('with no flag and no config the default broker is asked', async () => {
    const file = await loose([await createKey('production')])
    process.env.ZBC_KEY_BROKER_TOKEN = 'made-up-token'
    const asked: string[] = []
    const before = globalThis.fetch
    globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0]) => {
      asked.push(String(input))
      return Response.json({ error: 'stub' }, { status: 500 })
    }, before) as typeof fetch
    try {
      await expect(openSopsFile(file)).rejects.toThrow(DEFAULT_BROKER_URL)
    } finally {
      globalThis.fetch = before
    }
    expect(asked).toEqual([`${DEFAULT_BROKER_URL}/unwrap`])
  })

  test('a JSON file is opened the same way', async () => {
    const file = await loose([await createKey('production')], 'json')
    process.env.ZBC_KEY_BROKER_TOKEN = await person()

    expect((await openSopsFile(file, { broker: url })).document).toEqual(PLAIN)
  })

  test('a file that is not sops-encrypted is refused, and its content is not echoed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-open-file-'))
    roots.push(dir)
    const file = path.join(dir, 'plain.yaml')
    fs.writeFileSync(file, 'TOKEN: plaintext-made-up\n')

    const failure = await openSopsFile(file, { broker: url }).catch((err: Error) => err)

    expect((failure as Error).message).toContain('not a sops-encrypted')
    expect((failure as Error).message).not.toContain('plaintext-made-up')
  })

  test('a dotenv, ini or malformed file is refused with a fixed message that quotes none of it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-open-file-'))
    roots.push(dir)
    const contents: Record<string, string> = {
      'plain.env': 'TOKEN=env-secret-made-up\nOTHER=x\n',
      'broken.yaml': 'TOKEN: [yaml-secret-made-up\n  : : {\n',
      'sops.ini': '[default]\nTOKEN=ini-secret-made-up\n[sops]\nage__list_0__map_recipient=x\n',
    }
    for (const [name, text] of Object.entries(contents)) {
      const file = path.join(dir, name)
      fs.writeFileSync(file, text)

      const failure = (await openSopsFile(file, { broker: url }).catch(
        (err: Error) => err,
      )) as Error

      expect(failure.message).toBe(
        `${file} is not a sops-encrypted YAML or JSON file (dotenv and ini formats are not supported)`,
      )
    }
  })

  test('a config that cannot be read is not guessed past: the error names --broker', async () => {
    const file = await loose([await createKey('production')])
    fs.writeFileSync(
      path.join(path.dirname(file), 'zbc.config.ts'),
      "import 'a-package-that-is-not-installed-made-up'\nexport default {}\n",
    )
    process.env.ZBC_KEY_BROKER_TOKEN = await person()

    await expect(openSopsFile(file)).rejects.toThrow('--broker <url>')
    expect(await store.readLog(10).then((log) => log.map((entry) => entry.action))).toEqual([
      'create-key',
    ])
  })

  test('a sops file with no age recipient is refused by name', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-open-file-'))
    roots.push(dir)
    const file = path.join(dir, 'kms.yaml')
    fs.writeFileSync(file, 'A: ENC[AES256_GCM,data:x,iv:y,tag:z,type:str]\nsops:\n  kms: []\n')

    await expect(openSopsFile(file, { broker: url })).rejects.toThrow('no age recipient')
  })

  test('a path into the document: sops syntax, dotted, list positions', () => {
    expect(parseDocumentPath('["db"]["password"]')).toEqual(['db', 'password'])
    expect(parseDocumentPath('["hosts"][1]')).toEqual(['hosts', 1])
    expect(parseDocumentPath('["a.b"]')).toEqual(['a.b'])
    expect(parseDocumentPath('db.password')).toEqual(['db', 'password'])
    expect(() => parseDocumentPath('["db"]x')).toThrow('expected ["key"] or [0]')
    expect(() => parseDocumentPath(' ')).toThrow('empty')

    expect(valueAt(PLAIN, ['db', 'password'])).toBe('pw-made-up')
    expect(valueAt(PLAIN, ['hosts', 1])).toBe('two.example.com')
    expect(valueAt(PLAIN, parseDocumentPath('hosts.0'))).toBe('one.example.com')
    expect(() => valueAt(PLAIN, ['db', 'nope'])).toThrow('nothing at db.nope')
    expect(() => valueAt(PLAIN, ['hosts', 2])).toThrow('nothing at hosts.2')
    // Only digits are a list position: not blank, not negative, not a fraction.
    for (const bad of ['hosts.', 'hosts.-1', 'hosts.1.5', 'hosts. 1', 'hosts.0x1']) {
      expect(() => valueAt(PLAIN, parseDocumentPath(bad))).toThrow('nothing at hosts.')
    }
  })

  test('the command prints the value alone on stdout, the notice on stderr', async () => {
    const file = await loose([await createKey('production')])
    const env = await cliEnv()
    const cwd = path.dirname(file)

    const one = await runCli(
      cwd,
      ['secret', 'open', file, '--extract', '["db"]["password"]', '--broker', url],
      env,
    )
    expect(one.exitCode).toBe(0)
    expect(one.stdout).toBe('pw-made-up\n')
    expect(one.stderr).toContain(`asking the key broker at ${url}`)
    expect(one.stderr).not.toContain('pw-made-up')

    const whole = await runCli(cwd, ['secret', 'open', file, '--broker', url], env)
    expect(whole.exitCode).toBe(0)
    expect(parseYaml(whole.stdout)).toEqual(PLAIN)
  })

  test('the command fails with nothing on stdout when the path is not there', async () => {
    const file = await loose([await createKey('production')])

    const result = await runCli(
      path.dirname(file),
      ['secret', 'open', file, '--extract', 'db.missing', '--broker', url],
      await cliEnv(),
    )

    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('nothing at db.missing')
  })
})
