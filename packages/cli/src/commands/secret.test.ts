import { afterEach, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { parse as parseYamlDoc } from 'yaml'

/**
 * Command-level tests for `zbc secret …` (spec: Zabaca/zbc#18).
 *
 * The CLI runs as a real subprocess against a throwaway project directory, so
 * everything is exercised through the public interface: argv in, exit code +
 * stdout out, secrets.yaml on disk. The relay, when needed, is the REAL relay
 * handler running in-process via Bun.serve — only the browser is simulated.
 */

import { awaitsAgeKey } from '../engine/recipients'
import { createRelay } from '../../templates/apps/secret-relay/src/relay'
import { cleanupProjects, makeProject, runCli, spawnCli } from './fixtures'
import { execEnvironment, forwardedSignals, parseExecArgs } from './secret'
import {
  decryptWithDocumentKey,
  encryptForChannel,
  encryptWithDocumentKey,
  generateChannelKeypair,
  pairingCode,
} from '../../templates/apps/secret-relay/src/crypto'

const sleepMs = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

afterEach(() => {
  cleanupProjects()
})

describe('zbc add secret-relay', () => {
  test('scaffolds the app, vendors the cloudflare module, and generates the instance file', async () => {
    const root = makeProject()
    const result = await runCli(root, [
      'add',
      'secret-relay',
      '--account-id',
      'cf-acct-123',
      '--no-prompt',
    ])
    expect(result.exitCode).toBe(0)

    // app package scaffolded
    expect(fs.existsSync(path.join(root, 'packages/secret-relay/package.json'))).toBe(true)
    expect(fs.existsSync(path.join(root, 'packages/secret-relay/src/relay.ts'))).toBe(true)
    // module dependency vendored
    expect(fs.existsSync(path.join(root, 'packages/infra/modules/cloudflare/registry.json'))).toBe(
      true,
    )
    // instance file generated — committed declarative state, not an imperative deploy
    const instancePath = path.join(root, 'packages/infra/environments/production/secret-relay.ts')
    const instance = fs.readFileSync(instancePath, 'utf8')
    expect(instance).toContain("name: 'secret-relay'")
    expect(instance).toContain("accountId: 'cf-acct-123'")
    expect(instance).toContain('cloudflareModule.instance')
    // convergence stays in the graph: the command points at apply, not deploys itself
    expect(result.stdout).toContain('zbc apply production secret-relay')
  })
})

describe('zbc add auto-requests missing secrets', () => {
  test('after add, missing registry-declared secrets are collected via the relay', async () => {
    const relay = createRelay()
    const server = Bun.serve({ port: 0, fetch: relay.fetch })
    try {
      const root = makeProject()
      // module already vendored (no network), declaring one secret
      const modDir = path.join(root, 'packages/infra/modules/turso')
      fs.mkdirSync(modDir, { recursive: true })
      fs.writeFileSync(
        path.join(modDir, 'registry.json'),
        JSON.stringify({ name: 'turso', secrets: ['TURSO_API_TOKEN'] }),
      )
      // project has a relay instance the graph can converge
      fs.writeFileSync(
        path.join(root, 'packages/infra/environments/production/secret-relay.ts'),
        `const id = { parse: (x) => x }
export default {
  name: 'secret-relay', moduleName: 'cloudflare', imports: [], config: {},
  _definition: { configSchema: id, outputsSchema: id,
    apply: async () => ({ deployUrl: 'http://localhost:${server.port}', workerName: 'secret-relay' }) },
}
`,
      )

      const cli = spawnCli(root, ['add', 'turso'])
      const channelUrl = await cli.waitForStdout(/(http:\/\/\S+\/channels\/\S+#\S+)/)
      const url = new URL(channelUrl)
      const meta = (await (await fetch(`${url.origin}${url.pathname}/meta`)).json()) as {
        keys: string[]
      }
      expect(meta.keys).toEqual(['TURSO_API_TOKEN'])
      await fetch(`${url.origin}${url.pathname}/submission`, {
        method: 'POST',
        body: JSON.stringify(
          await encryptForChannel(
            url.hash.slice(1),
            JSON.stringify({ TURSO_API_TOKEN: 'tok-from-add' }),
          ),
        ),
      })
      const result = await cli.result
      expect(result.exitCode).toBe(0)
      const written = fs.readFileSync(
        path.join(root, 'packages/infra/environments/production/secrets.yaml'),
        'utf8',
      )
      expect(parseYamlDoc(written).TURSO_API_TOKEN).toBe('tok-from-add')
    } finally {
      server.stop(true)
    }
  })

  test('--no-prompt skips the request and just prints what is missing', async () => {
    const root = makeProject()
    const modDir = path.join(root, 'packages/infra/modules/turso')
    fs.mkdirSync(modDir, { recursive: true })
    fs.writeFileSync(
      path.join(modDir, 'registry.json'),
      JSON.stringify({ name: 'turso', secrets: ['TURSO_API_TOKEN'] }),
    )
    const result = await runCli(root, ['add', 'turso', '--no-prompt'])
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('TURSO_API_TOKEN')
    expect(
      fs.existsSync(path.join(root, 'packages/infra/environments/production/secrets.yaml')),
    ).toBe(false)
  })
})

describe('zbc secret edit', () => {
  test('full sops round-trip: browser edits the decrypted YAML, sops re-encrypts on save', async () => {
    const { execSync } = await import('node:child_process')
    const keyOut = execSync('age-keygen 2>/dev/null').toString()
    const ageSecretKey = keyOut.match(/AGE-SECRET-KEY-\S+/)![0]
    const agePublicKey = keyOut.match(/public key: (\S+)/)![1]

    const root = makeProject()
    fs.writeFileSync(path.join(root, '.sops.yaml'), `creation_rules:\n  - age: ${agePublicKey}\n`)
    const secretsPath = path.join(root, 'packages/infra/environments/production/secrets.yaml')
    execSync(
      `sops --config ${root}/.sops.yaml --filename-override ${secretsPath} -e --input-type yaml --output-type yaml /dev/stdin > ${secretsPath}`,
      { input: 'OLD_KEY: old-value\n', env: { ...process.env } },
    )

    const relay = createRelay()
    const server = Bun.serve({ port: 0, fetch: relay.fetch })
    try {
      const cli = spawnCli(
        root,
        ['secret', 'edit', 'production', '--relay', `http://localhost:${server.port}`],
        { SOPS_AGE_KEY: ageSecretKey },
      )
      // editor prints channel URL with a symmetric document key in the fragment
      const channelUrl = await cli.waitForStdout(/(http:\/\/\S+\/channels\/\S+#\S+)/)
      const url = new URL(channelUrl)
      const docKey = url.hash.slice(1)
      const base = `${url.origin}${url.pathname}`

      // simulated browser: fetch + decrypt the document, edit it, submit back
      const doc = (await (await fetch(`${base}/document`)).json()) as { iv: string; ct: string }
      const plaintext = await decryptWithDocumentKey(docKey, doc)
      expect(plaintext).toContain('OLD_KEY: old-value')

      const edited = plaintext + 'NEW_KEY: new-value\n'
      await fetch(`${base}/submission`, {
        method: 'POST',
        body: JSON.stringify({ document: await encryptWithDocumentKey(docKey, edited) }),
      })

      const result = await cli.result
      expect(result.exitCode).toBe(0)

      const onDisk = fs.readFileSync(secretsPath, 'utf8')
      expect(onDisk).not.toContain('new-value')
      expect(onDisk).toContain('ENC[')
      const decrypted = execSync(`sops -d ${secretsPath}`, {
        env: { ...process.env, SOPS_AGE_KEY: ageSecretKey },
      }).toString()
      expect(decrypted).toContain('OLD_KEY: old-value')
      expect(decrypted).toContain('NEW_KEY: new-value')
    } finally {
      server.stop(true)
    }
  }, 20000)
})

describe('zbc secret list', () => {
  test('reports set vs missing for registry-declared keys, names only — never values', async () => {
    const root = makeProject({ secrets: 'TURSO_API_TOKEN: tok-secret-77\nEXTRA_KEY: extra-val\n' })
    // a vendored module declaring its required secrets
    const modDir = path.join(root, 'packages/infra/modules/turso')
    fs.mkdirSync(modDir, { recursive: true })
    fs.writeFileSync(
      path.join(modDir, 'registry.json'),
      JSON.stringify({ name: 'turso', secrets: ['TURSO_API_TOKEN', 'TURSO_ORG'] }),
    )

    const result = await runCli(root, ['secret', 'list'])
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toMatch(/TURSO_API_TOKEN\s+set/)
    expect(result.stdout).toMatch(/TURSO_ORG\s+missing/)
    expect(result.stdout).toMatch(/EXTRA_KEY\s+set/)
    expect(result.stdout).not.toContain('tok-secret-77')
    expect(result.stdout).not.toContain('extra-val')
  })
  test('in a subtree project, declared keys come from the modules the instances use', async () => {
    // No packages/infra/modules at all: a subtree project has that folder only
    // when it wrote a module of its own.
    const root = makeProject({
      secrets: 'ROOT_TOKEN: tok-secret-77\n',
      instances: {
        'token.ts':
          "export default { name: 'token', moduleName: 'token', _definition: {}, imports: [] }\n",
      },
    })
    const vendor = path.join(root, 'vendor/zbc')
    fs.mkdirSync(path.join(vendor, 'src'), { recursive: true })
    fs.writeFileSync(path.join(vendor, 'src/define-module.ts'), 'export {}\n')
    const manifests: Record<string, object> = {
      token: { name: 'token', modules: ['api'], secrets: ['ROOT_TOKEN'] },
      api: { name: 'api', kind: 'library', secrets: ['API_ACCOUNT'] },
      // vendored like every built-in, used by no instance
      turso: { name: 'turso', secrets: ['TURSO_API_TOKEN'] },
    }
    for (const [name, manifest] of Object.entries(manifests)) {
      fs.mkdirSync(path.join(vendor, 'modules', name), { recursive: true })
      fs.writeFileSync(
        path.join(vendor, 'modules', name, 'registry.json'),
        JSON.stringify(manifest),
      )
    }

    const result = await runCli(root, ['secret', 'list'])
    expect(result.stderr).toBe('')
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toMatch(/ROOT_TOKEN\s+set\n/)
    expect(result.stdout).toMatch(/API_ACCOUNT\s+missing/)
    expect(result.stdout).not.toContain('TURSO_API_TOKEN')
    expect(result.stdout).not.toContain('tok-secret-77')
  })
})

describe('zbc secret request', () => {
  test('collects a missing key through the relay: browser submits E2E-encrypted, CLI writes secrets.yaml', async () => {
    const root = makeProject({ secrets: 'EXISTING: keep-me\n' })
    const relay = createRelay()
    const server = Bun.serve({ port: 0, fetch: relay.fetch })
    try {
      const cli = spawnCli(root, [
        'secret',
        'request',
        'TURSO_API_TOKEN',
        '--relay',
        `http://localhost:${server.port}`,
      ])

      // CLI prints the channel URL with the public key in the fragment
      const channelUrl = await cli.waitForStdout(/(http:\/\/\S+\/channels\/\S+#\S+)/)
      const url = new URL(channelUrl)
      const channelPublicKey = url.hash.slice(1)

      // Simulated browser: fetch channel meta, then submit encrypted values
      const meta = (await (await fetch(`${url.origin}${url.pathname}/meta`)).json()) as {
        keys: string[]
      }
      expect(meta.keys).toEqual(['TURSO_API_TOKEN'])

      const payload = await encryptForChannel(
        channelPublicKey,
        JSON.stringify({ TURSO_API_TOKEN: 'tok-new-secret-42' }),
      )
      const submit = await fetch(`${url.origin}${url.pathname}/submission`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      expect(submit.ok).toBe(true)

      const result = await cli.result
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain('✓ TURSO_API_TOKEN written to production/secrets.yaml')
      // the value never surfaces anywhere observable
      expect(result.stdout).not.toContain('tok-new-secret-42')
      expect(result.stderr).not.toContain('tok-new-secret-42')

      const written = fs.readFileSync(
        path.join(root, 'packages/infra/environments/production/secrets.yaml'),
        'utf8',
      )
      expect(written).toContain('TURSO_API_TOKEN: tok-new-secret-42')
      expect(written).toContain('EXISTING: keep-me')
    } finally {
      server.stop(true)
    }
  })

  test('the channel URL serves the request page to the human', async () => {
    const relay = createRelay()
    const server = Bun.serve({ port: 0, fetch: relay.fetch })
    try {
      const root = makeProject()
      const cli = spawnCli(root, [
        'secret',
        'request',
        'PAGE_KEY',
        '--relay',
        `http://localhost:${server.port}`,
        '--timeout',
        '1',
      ])
      const channelUrl = await cli.waitForStdout(/(http:\/\/\S+\/channels\/\S+#\S+)/)
      const url = new URL(channelUrl)
      const res = await fetch(`${url.origin}${url.pathname}`)
      expect(res.headers.get('content-type')).toContain('text/html')
      const html = await res.text()
      expect(html.toLowerCase()).toContain('pairing code')
      await cli.result
    } finally {
      server.stop(true)
    }
  })

  test('channels are single-use: a second submission is rejected and a consumed channel is gone', async () => {
    const root = makeProject()
    const relay = createRelay()

    // The CLI polls GET /submission, and that read DELETES the channel — single-use
    // is the property, not an accident. So a poll landing between the two POSTs below
    // makes the second one 404 "no such channel" instead of the 409 this test is about,
    // roughly one run in seven. Hold the CLI off the collection until the second
    // submission has been answered, by giving it the relay's own pre-submission reply
    // (404 "not yet submitted"), which its poll loop already treats as "keep waiting".
    let collectable = false
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const { pathname } = new URL(req.url)
        if (!collectable && req.method === 'GET' && pathname.endsWith('/submission')) {
          return new Response(JSON.stringify({ error: 'not yet submitted' }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          })
        }
        return relay.fetch(req)
      },
    })
    try {
      const cli = spawnCli(root, [
        'secret',
        'request',
        'ONE_SHOT',
        '--relay',
        `http://localhost:${server.port}`,
      ])
      const channelUrl = await cli.waitForStdout(/(http:\/\/\S+\/channels\/\S+#\S+)/)
      const url = new URL(channelUrl)
      const base = `${url.origin}${url.pathname}`

      const payload = await encryptForChannel(
        url.hash.slice(1),
        JSON.stringify({ ONE_SHOT: 'first-value' }),
      )
      expect(
        (await fetch(`${base}/submission`, { method: 'POST', body: JSON.stringify(payload) })).ok,
      ).toBe(true)

      // second submission: rejected
      const second = await fetch(`${base}/submission`, {
        method: 'POST',
        body: JSON.stringify(
          await encryptForChannel(url.hash.slice(1), JSON.stringify({ ONE_SHOT: 'attacker' })),
        ),
      })
      expect(second.status).toBe(409)

      collectable = true
      const result = await cli.result
      expect(result.exitCode).toBe(0)
      const written = fs.readFileSync(
        path.join(root, 'packages/infra/environments/production/secrets.yaml'),
        'utf8',
      )
      expect(written).toContain('ONE_SHOT: first-value')

      // consumed channel is deleted entirely
      expect((await fetch(`${base}/meta`)).status).toBe(404)
    } finally {
      server.stop(true)
    }
  })

  test('channels expire with the request timeout: a late submission is rejected server-side', async () => {
    const root = makeProject()
    const relay = createRelay()
    const server = Bun.serve({ port: 0, fetch: relay.fetch })
    try {
      const cli = spawnCli(root, [
        'secret',
        'request',
        'TOO_LATE',
        '--relay',
        `http://localhost:${server.port}`,
        '--timeout',
        '1',
      ])
      const channelUrl = await cli.waitForStdout(/(http:\/\/\S+\/channels\/\S+#\S+)/)
      const url = new URL(channelUrl)
      const publicKey = url.hash.slice(1)
      await cli.result // CLI has given up; channel TTL has passed

      const late = await fetch(`${url.origin}${url.pathname}/submission`, {
        method: 'POST',
        body: JSON.stringify(await encryptForChannel(publicKey, JSON.stringify({ TOO_LATE: 'x' }))),
      })
      expect(late.ok).toBe(false)
    } finally {
      server.stop(true)
    }
  })

  test('a submission that fails decryption fails the request loudly and writes nothing', async () => {
    const root = makeProject()
    const relay = createRelay()
    const server = Bun.serve({ port: 0, fetch: relay.fetch })
    try {
      const cli = spawnCli(root, [
        'secret',
        'request',
        'TAMPERED',
        '--relay',
        `http://localhost:${server.port}`,
      ])
      const channelUrl = await cli.waitForStdout(/(http:\/\/\S+\/channels\/\S+#\S+)/)
      const url = new URL(channelUrl)

      // encrypt to the WRONG key — as an interloper without the fragment would
      const { publicKeyB64: wrongKey } = await generateChannelKeypair()
      await fetch(`${url.origin}${url.pathname}/submission`, {
        method: 'POST',
        body: JSON.stringify(
          await encryptForChannel(wrongKey, JSON.stringify({ TAMPERED: 'evil' })),
        ),
      })

      const result = await cli.result
      expect(result.exitCode).not.toBe(0)
      expect((result.stdout + result.stderr).toLowerCase()).toMatch(/decrypt|tamper/)
      expect(
        fs.existsSync(path.join(root, 'packages/infra/environments/production/secrets.yaml')),
      ).toBe(false)
    } finally {
      server.stop(true)
    }
  })

  test('CLI prints a pairing code derived from the channel public key in the URL fragment', async () => {
    const root = makeProject()
    const relay = createRelay()
    const server = Bun.serve({ port: 0, fetch: relay.fetch })
    try {
      const cli = spawnCli(root, [
        'secret',
        'request',
        'PAIRED',
        '--relay',
        `http://localhost:${server.port}`,
        '--timeout',
        '1',
      ])
      const channelUrl = await cli.waitForStdout(/(http:\/\/\S+\/channels\/\S+#\S+)/)
      const fragmentKey = new URL(channelUrl).hash.slice(1)

      // the code the browser page would derive from the fragment must be printed by the CLI
      const expected = await pairingCode(fragmentKey)
      expect(expected).toMatch(/^[A-Z2-9]{2}-[A-Z2-9]{2}$/)
      const printed = await cli.waitForStdout(/[Pp]airing code:\s+(\S+)/)
      expect(printed).toBe(expected)
      await cli.result
    } finally {
      server.stop(true)
    }
  })

  test('with .sops.yaml present, auto-creates secrets.yaml encrypted — value never lands in plaintext', async () => {
    const root = makeProject() // no secrets.yaml yet
    const { execSync } = await import('node:child_process')
    const keyOut = execSync('age-keygen 2>/dev/null').toString()
    const ageSecretKey = keyOut.match(/AGE-SECRET-KEY-\S+/)![0]
    const agePublicKey = keyOut.match(/public key: (\S+)/)![1]
    fs.writeFileSync(path.join(root, '.sops.yaml'), `creation_rules:\n  - age: ${agePublicKey}\n`)

    const relay = createRelay()
    const server = Bun.serve({ port: 0, fetch: relay.fetch })
    try {
      const cli = spawnCli(root, [
        'secret',
        'request',
        'ENCRYPTED_KEY',
        '--relay',
        `http://localhost:${server.port}`,
      ])
      const channelUrl = await cli.waitForStdout(/(http:\/\/\S+\/channels\/\S+#\S+)/)
      const url = new URL(channelUrl)
      await fetch(`${url.origin}${url.pathname}/submission`, {
        method: 'POST',
        body: JSON.stringify(
          await encryptForChannel(
            url.hash.slice(1),
            JSON.stringify({ ENCRYPTED_KEY: 'sekrit-99' }),
          ),
        ),
      })
      const result = await cli.result
      expect(result.exitCode).toBe(0)

      const secretsPath = path.join(root, 'packages/infra/environments/production/secrets.yaml')
      const onDisk = fs.readFileSync(secretsPath, 'utf8')
      expect(onDisk).not.toContain('sekrit-99')
      expect(onDisk).toContain('sops')
      expect(onDisk).toContain('ENC[')

      const decrypted = execSync(`sops -d ${secretsPath}`, {
        env: { ...process.env, SOPS_AGE_KEY: ageSecretKey },
      }).toString()
      expect(decrypted).toContain('ENCRYPTED_KEY: sekrit-99')
    } finally {
      server.stop(true)
    }
  })

  test('trims pasted whitespace; an all-whitespace value fails the request and writes nothing', async () => {
    const relay = createRelay()
    const server = Bun.serve({ port: 0, fetch: relay.fetch })
    try {
      // trailing newline (the classic paste bug) is trimmed
      const root = makeProject()
      const cli = spawnCli(root, [
        'secret',
        'request',
        'PADDED',
        '--relay',
        `http://localhost:${server.port}`,
      ])
      const channelUrl = await cli.waitForStdout(/(http:\/\/\S+\/channels\/\S+#\S+)/)
      const url = new URL(channelUrl)
      await fetch(`${url.origin}${url.pathname}/submission`, {
        method: 'POST',
        body: JSON.stringify(
          await encryptForChannel(url.hash.slice(1), JSON.stringify({ PADDED: '  tok-pad\n' })),
        ),
      })
      expect((await cli.result).exitCode).toBe(0)
      const written = fs.readFileSync(
        path.join(root, 'packages/infra/environments/production/secrets.yaml'),
        'utf8',
      )
      expect(parseYamlDoc(written).PADDED).toBe('tok-pad')

      // all-whitespace value: request fails, nothing written
      const root2 = makeProject()
      const cli2 = spawnCli(root2, [
        'secret',
        'request',
        'BLANK',
        '--relay',
        `http://localhost:${server.port}`,
      ])
      const channelUrl2 = await cli2.waitForStdout(/(http:\/\/\S+\/channels\/\S+#\S+)/)
      const url2 = new URL(channelUrl2)
      await fetch(`${url2.origin}${url2.pathname}/submission`, {
        method: 'POST',
        body: JSON.stringify(
          await encryptForChannel(url2.hash.slice(1), JSON.stringify({ BLANK: '   \n' })),
        ),
      })
      const result2 = await cli2.result
      expect(result2.exitCode).not.toBe(0)
      expect(
        fs.existsSync(path.join(root2, 'packages/infra/environments/production/secrets.yaml')),
      ).toBe(false)
    } finally {
      server.stop(true)
    }
  })

  test('without --relay and no secret-relay instance, errors telling you to run zbc add secret-relay', async () => {
    const root = makeProject()
    const result = await runCli(root, ['secret', 'request', 'SOME_KEY'])
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout + result.stderr).toContain('zbc add secret-relay')
  })

  test('resolves the relay by converging the secret-relay instance and reading its deployUrl output', async () => {
    const relay = createRelay()
    const server = Bun.serve({ port: 0, fetch: relay.fetch })
    try {
      const root = makeProject()
      // A minimal instance the engine can discover and apply: its `apply`
      // "deploys" nothing and emits the in-process relay's URL as deployUrl.
      fs.writeFileSync(
        path.join(root, 'packages/infra/environments/production/secret-relay.ts'),
        `const id = { parse: (x) => x }
export default {
  name: 'secret-relay',
  moduleName: 'cloudflare',
  imports: [],
  config: {},
  _definition: {
    configSchema: id,
    outputsSchema: id,
    apply: async () => ({ deployUrl: 'http://localhost:${server.port}', workerName: 'secret-relay' }),
  },
}
`,
      )

      const cli = spawnCli(root, ['secret', 'request', 'VIA_GRAPH'])
      const channelUrl = await cli.waitForStdout(/(http:\/\/\S+\/channels\/\S+#\S+)/)
      const url = new URL(channelUrl)
      await fetch(`${url.origin}${url.pathname}/submission`, {
        method: 'POST',
        body: JSON.stringify(
          await encryptForChannel(url.hash.slice(1), JSON.stringify({ VIA_GRAPH: 'graph-val' })),
        ),
      })
      const result = await cli.result
      expect(result.exitCode).toBe(0)
      const written = fs.readFileSync(
        path.join(root, 'packages/infra/environments/production/secrets.yaml'),
        'utf8',
      )
      expect(parseYamlDoc(written).VIA_GRAPH).toBe('graph-val')
    } finally {
      server.stop(true)
    }
  })

  test('times out when nobody submits: non-zero exit, names the still-missing keys', async () => {
    const root = makeProject()
    const relay = createRelay()
    const server = Bun.serve({ port: 0, fetch: relay.fetch })
    try {
      const result = await runCli(root, [
        'secret',
        'request',
        'NEVER_ARRIVES',
        '--relay',
        `http://localhost:${server.port}`,
        '--timeout',
        '1',
      ])
      expect(result.exitCode).not.toBe(0)
      expect(result.stdout + result.stderr).toContain('still missing: NEVER_ARRIVES')
    } finally {
      server.stop(true)
    }
  })

  test('skips keys that are already set: exit 0, reports "already set", never needs a relay', async () => {
    const root = makeProject({ secrets: 'TURSO_API_TOKEN: tok-abc123\n' })

    const result = await runCli(root, ['secret', 'request', 'TURSO_API_TOKEN'])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('TURSO_API_TOKEN')
    expect(result.stdout.toLowerCase()).toContain('already set')
    // the value must never surface on stdout/stderr
    expect(result.stdout).not.toContain('tok-abc123')
    expect(result.stderr).not.toContain('tok-abc123')
  })
})

/**
 * `zbc secret get` — the one value a local script needs.
 *
 * Eight sites across two consumers re-implemented this as `sops -d … | grep`
 * against plaintext, so the assertions are what a shell substitution needs: the
 * value alone on stdout, and a failure that says nothing rather than the word
 * "undefined".
 */
describe('zbc secret get', () => {
  test('prints one value and nothing else', async () => {
    const root = makeProject({ secrets: 'TURSO_API_TOKEN: tok-abc123\nOTHER: nope\n' })

    const result = await runCli(root, ['secret', 'get', 'production', 'TURSO_API_TOKEN'])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe('tok-abc123\n')
  })

  test('reads the environment it was given, not the default', async () => {
    const root = makeProject({ env: 'preview', secrets: 'API: preview-value\n' })

    const result = await runCli(root, ['secret', 'get', 'preview', 'API'])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe('preview-value\n')
  })

  test('a key that is not there fails, names the key, and writes nothing to stdout', async () => {
    const root = makeProject({ secrets: 'PRESENT: yes\n' })

    const result = await runCli(root, ['secret', 'get', 'production', 'ABSENT'])

    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('ABSENT')
  })

  test('a blank value fails unless --allow-blank says a placeholder is expected', async () => {
    const root = makeProject({ secrets: 'PLACEHOLDER:\n' })

    const refused = await runCli(root, ['secret', 'get', 'production', 'PLACEHOLDER'])
    expect(refused.exitCode).not.toBe(0)

    const allowed = await runCli(root, [
      'secret',
      'get',
      'production',
      'PLACEHOLDER',
      '--allow-blank',
    ])
    expect(allowed.exitCode).toBe(0)
    expect(allowed.stdout).toBe('\n')
  })

  test('an environment the project does not declare is refused by name', async () => {
    const root = makeProject({ secrets: 'A: b\n' })

    const result = await runCli(root, ['secret', 'get', 'staging', 'A'])

    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('staging')
  })
})

/**
 * `zbc secret exec`: a command run with an environment's decrypted secrets in
 * its environment. Every value here is invented. The tests that matter most are
 * the ones about absence: a value must reach the child and no other place.
 */
describe('zbc secret exec', () => {
  const FIRST = 'inv-first-7f3a91c2'
  const SECOND = 'inv-second-b84d0e55'
  const secrets = `FIRST_TOKEN: ${FIRST}\nSECOND_TOKEN: ${SECOND}\n`

  function listFiles(dir: string): string[] {
    return fs
      .readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .toSorted()
  }

  test('the child sees every secret of the environment, and the project is unchanged', async () => {
    const root = makeProject({ secrets })
    const before = listFiles(root)

    const result = await runCli(root, [
      'secret',
      'exec',
      'production',
      '--',
      'sh',
      '-c',
      'printf "%s,%s" "$FIRST_TOKEN" "$SECOND_TOKEN"',
    ])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(`${FIRST},${SECOND}`)
    expect(listFiles(root)).toEqual(before)
  })

  test('zbc itself prints no value and has none in its own command line', async () => {
    const root = makeProject({ secrets })

    // The child reads its parent's (zbc's) argv, which is what `ps` would show.
    const result = await runCli(root, [
      'secret',
      'exec',
      'production',
      '--',
      'sh',
      '-c',
      'ps -o args= -p $PPID >&2; true',
    ])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toContain('secret exec')
    expect(result.stderr).not.toContain(FIRST)
    expect(result.stderr).not.toContain(SECOND)
    expect(result.stdout).not.toContain(FIRST)
    expect(result.stdout).not.toContain(SECOND)
  })

  test('--only passes the named secrets and keeps the rest out', async () => {
    const root = makeProject({ secrets })

    const result = await runCli(root, [
      'secret',
      'exec',
      'production',
      '--only',
      'SECOND_TOKEN',
      '--',
      'sh',
      '-c',
      'printf "[%s][%s]" "${FIRST_TOKEN-unset}" "$SECOND_TOKEN"',
    ])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(`[unset][${SECOND}]`)
  })

  test('--only takes a comma separated list', async () => {
    const root = makeProject({ secrets })

    const result = await runCli(root, [
      'secret',
      'exec',
      'production',
      '--only',
      'FIRST_TOKEN,SECOND_TOKEN',
      '--',
      'sh',
      '-c',
      'printf "%s,%s" "$FIRST_TOKEN" "$SECOND_TOKEN"',
    ])

    expect(result.stdout).toBe(`${FIRST},${SECOND}`)
  })

  test('--only naming an absent key fails by name, runs nothing and prints no value', async () => {
    const root = makeProject({ secrets })
    const marker = path.join(root, 'ran')

    const result = await runCli(root, [
      'secret',
      'exec',
      'production',
      '--only',
      'FIRST_TOKEN,ABSENT_TOKEN',
      '--',
      'sh',
      '-c',
      `touch ${marker}`,
    ])

    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('ABSENT_TOKEN')
    expect(result.stdout + result.stderr).not.toContain(FIRST)
    expect(fs.existsSync(marker)).toBe(false)
  })

  test('the child exit code is the command exit code', async () => {
    const root = makeProject({ secrets })

    const result = await runCli(root, ['secret', 'exec', 'production', '--', 'sh', '-c', 'exit 7'])

    expect(result.exitCode).toBe(7)
  })

  test('a child ended by a signal exits as a shell reports it', async () => {
    const root = makeProject({ secrets })

    const result = await runCli(root, [
      'secret',
      'exec',
      'production',
      '--',
      'sh',
      '-c',
      'kill -TERM $$',
    ])

    expect(result.exitCode).toBe(143)
  })

  test('a SIGTERM sent to zbc reaches the child', async () => {
    const root = makeProject({ secrets })
    const run = spawnCli(root, [
      'secret',
      'exec',
      'production',
      '--',
      'sh',
      '-c',
      // Ends by itself after about ten seconds, so a lost signal fails the
      // assertions below rather than leaving the child running.
      'trap "echo got-term; exit 9" TERM; echo ready; i=0; while [ $i -lt 100 ]; do i=$((i+1)); sleep 0.1; done; exit 3',
    ])

    await run.waitForStdout(/ready/)
    run.proc.kill('SIGTERM')
    const result = await run.result

    expect(result.stdout).toContain('got-term')
    expect(result.exitCode).toBe(9)
  })

  test('a SIGTERM that arrives before the child is ready does not leave it running', async () => {
    const root = makeProject({ secrets })
    const marker = path.join(root, 'child-got-ready')
    const run = spawnCli(root, [
      'secret',
      'exec',
      'production',
      '--',
      'sh',
      '-c',
      // Not ready for a second: zbc has started it, and its handlers are in,
      // well before then. A child that outlived zbc would write the marker.
      `sleep 1; touch ${marker}; sleep 5`,
    ])

    await sleepMs(400)
    run.proc.kill('SIGTERM')
    const result = await run.result
    await sleepMs(1500)

    expect(result.exitCode).toBe(143)
    expect(fs.existsSync(marker)).toBe(false)
  })

  test('Ctrl-C at a terminal reaches the child once, and zbc waits for its shutdown and exit code', async () => {
    const root = makeProject({ secrets })
    let output = ''
    const proc = Bun.spawn(
      [
        'bun',
        path.join(import.meta.dir, '../index.ts'),
        'secret',
        'exec',
        'production',
        '--',
        'sh',
        '-c',
        'trap "echo got-int; sleep 0.5; echo cleaned-up; exit 4" INT; echo ready; i=0; while [ $i -lt 100 ]; do i=$((i+1)); sleep 0.1; done; exit 3',
      ],
      {
        cwd: root,
        terminal: {
          cols: 80,
          rows: 24,
          data(_terminal, data) {
            output += new TextDecoder().decode(data)
          },
        },
      },
    )

    const deadline = Date.now() + 4000
    while (!output.includes('ready') && Date.now() < deadline) await sleepMs(20)
    expect(output).toContain('ready')
    proc.terminal!.write('\x03')
    const exitCode = await proc.exited

    // The terminal sent the one SIGINT to the child's process group; zbc did
    // not send a second one, did not end ahead of the child's shutdown, and
    // returned the child's own exit code.
    expect(output.match(/got-int/g)?.length).toBe(1)
    expect(output).toContain('cleaned-up')
    expect(exitCode).toBe(4)
  })

  test('with no terminal, SIGINT sent to zbc reaches the child and its exit code comes back', async () => {
    const root = makeProject({ secrets })
    const run = spawnCli(root, [
      'secret',
      'exec',
      'production',
      '--',
      'sh',
      '-c',
      'trap "echo got-int; exit 4" INT; echo ready; i=0; while [ $i -lt 100 ]; do i=$((i+1)); sleep 0.1; done; exit 3',
    ])

    await run.waitForStdout(/ready/)
    run.proc.kill('SIGINT')
    const result = await run.result

    expect(result.stdout).toContain('got-int')
    expect(result.exitCode).toBe(4)
  })

  test('the words after -- go to the command, even --help', async () => {
    const root = makeProject({ secrets })

    const result = await runCli(root, [
      'secret',
      'exec',
      'production',
      '--',
      'echo',
      '--help',
      '-h',
    ])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe('--help -h\n')
  })

  test('a command that is not there exits 127 and names only the command', async () => {
    const root = makeProject({ secrets })

    const result = await runCli(root, ['secret', 'exec', 'production', '--', 'zbc-no-such-command'])

    expect(result.exitCode).toBe(127)
    expect(result.stderr).toContain('zbc-no-such-command')
    expect(result.stdout + result.stderr).not.toContain(FIRST)
    expect(result.stdout + result.stderr).not.toContain(SECOND)
  })

  test('keys that cannot be variables are named as left out, and their values are not', async () => {
    const hidden = 'inv-hidden-1c9e5a07'
    const root = makeProject({
      secrets: `${secrets}not-a-name: ${hidden}\nBLANK:\nNESTED:\n  inner: ${hidden}\n`,
    })

    const result = await runCli(root, [
      'secret',
      'exec',
      'production',
      '--',
      'sh',
      '-c',
      'printf "%s" "$FIRST_TOKEN"',
    ])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(FIRST)
    expect(result.stderr).toContain('not-a-name')
    expect(result.stderr).toContain('BLANK')
    expect(result.stderr).toContain('NESTED')
    expect(result.stderr).not.toContain(hidden)
  })

  test('without a command it says how to use it and runs nothing', async () => {
    const root = makeProject({ secrets })

    const result = await runCli(root, ['secret', 'exec', 'production'])

    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('zbc secret exec')
    expect(result.stdout + result.stderr).not.toContain(FIRST)
  })

  async function refused(args: string[], projectSecrets = secrets) {
    const root = makeProject({ secrets: projectSecrets })
    const marker = path.join(root, 'ran')
    const result = await runCli(root, [
      'secret',
      'exec',
      'production',
      ...args,
      '--',
      'sh',
      '-c',
      `touch ${marker}; printf "%s" "$FIRST_TOKEN"`,
    ])
    expect(fs.existsSync(marker)).toBe(false)
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).not.toContain(FIRST)
    expect(result.stdout + result.stderr).not.toContain(SECOND)
    return result
  }

  test('an empty --only is refused and never widens to every secret', async () => {
    for (const args of [['--only', ''], ['--only='], ['--only', ' , '], ['--only']]) {
      const result = await refused(args)
      expect(result.stderr).toContain('--only')
    }
  })

  test('an option zbc does not know is refused before the command runs', async () => {
    const result = await refused(['--onyl', 'FIRST_TOKEN'])
    expect(result.stderr).toContain('--onyl')
  })

  test('a second word before -- is refused', async () => {
    const result = await refused(['FIRST_TOKEN'])
    expect(result.stderr).toContain('FIRST_TOKEN')
  })

  test('--only given twice passes both lists', async () => {
    const root = makeProject({ secrets })

    const result = await runCli(root, [
      'secret',
      'exec',
      'production',
      '--only',
      'FIRST_TOKEN',
      '--only=SECOND_TOKEN',
      '--',
      'sh',
      '-c',
      'printf "%s,%s" "$FIRST_TOKEN" "$SECOND_TOKEN"',
    ])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(`${FIRST},${SECOND}`)
    expect(result.stderr).not.toContain('at ')
  })

  test('a value holding a NUL byte is refused by key, not as a missing command', async () => {
    const nul = 'inv-nul-5d2b'
    const result = await refused(['--only', 'BROKEN'], `${secrets}BROKEN: "${nul}\\0tail"\n`)

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('BROKEN')
    expect(result.stderr).toContain('NUL')
    expect(result.stderr).not.toContain(nul)
  })

  test('without --only a NUL value is left out by name and the rest is passed', async () => {
    const nul = 'inv-nul-5d2b'
    const root = makeProject({ secrets: `${secrets}BROKEN: "${nul}\\0tail"\n` })

    const result = await runCli(root, [
      'secret',
      'exec',
      'production',
      '--',
      'sh',
      '-c',
      'printf "%s" "$FIRST_TOKEN"',
    ])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(FIRST)
    expect(result.stderr).toContain('BROKEN')
    expect(result.stderr).not.toContain(nul)
  })

  test('--only naming a structured value is refused by name', async () => {
    const hidden = 'inv-nested-3e8f'
    const result = await refused(['--only', 'NESTED'], `${secrets}NESTED:\n  inner: ${hidden}\n`)

    expect(result.stderr).toContain('NESTED')
    expect(result.stderr).not.toContain(hidden)
    expect(result.stderr).not.toContain('[object')
  })

  test('a secret that changes how the command starts is passed with a warning by name', async () => {
    const loaderValue = 'inv-loader-value-91'
    const root = makeProject({ secrets: `${secrets}NODE_OPTIONS: ${loaderValue}\n` })

    const result = await runCli(root, [
      'secret',
      'exec',
      'production',
      '--only',
      'NODE_OPTIONS',
      '--',
      '/bin/sh',
      '-c',
      'printf "%s" "$NODE_OPTIONS"',
    ])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(loaderValue)
    expect(result.stderr).toContain('NODE_OPTIONS')
    expect(result.stderr).not.toContain(loaderValue)
  })

  test('an environment the project does not declare is refused by name', async () => {
    const root = makeProject({ secrets })

    const result = await runCli(root, ['secret', 'exec', 'staging', '--', 'true'])

    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('staging')
  })
})

describe('execEnvironment', () => {
  test('a name that cannot be a variable is refused under --only without its value', () => {
    expect(() => execEnvironment({ 'bad-name': 'inv-value-aa11' }, ['bad-name'])).toThrow(
      /"bad-name"/,
    )
    try {
      execEnvironment({ 'bad-name': 'inv-value-aa11' }, ['bad-name'])
    } catch (err) {
      expect((err as Error).message).not.toContain('inv-value-aa11')
    }
  })

  test('numbers and booleans are passed as text; blanks are left out', () => {
    expect(execEnvironment({ PORT: 8080, FLAG: true, EMPTY: '' })).toEqual({
      vars: { PORT: '8080', FLAG: 'true' },
      skipped: ['EMPTY'],
      loader: [],
    })
  })

  test('the names that change how a command starts are reported, whichever way they got in', () => {
    const secrets = {
      PATH: 'a',
      LD_PRELOAD: 'b',
      DYLD_INSERT_LIBRARIES: 'c',
      NODE_OPTIONS: 'd',
      BUN_OPTIONS: 'e',
      FINE: 'f',
    }
    expect(execEnvironment(secrets).loader.toSorted()).toEqual(
      ['BUN_OPTIONS', 'DYLD_INSERT_LIBRARIES', 'LD_PRELOAD', 'NODE_OPTIONS', 'PATH'].toSorted(),
    )
    expect(execEnvironment(secrets, ['PATH', 'FINE']).loader).toEqual(['PATH'])
  })

  test('a structured value or a NUL byte is refused under --only, by key', () => {
    expect(() => execEnvironment({ A: { b: 'inv-1' } }, ['A'])).toThrow(/"A"/)
    expect(() => execEnvironment({ A: 'inv\0two' }, ['A'])).toThrow(/"A".*NUL/)
  })
})

describe('parseExecArgs', () => {
  test('reads the environment and every --only, in either spelling', () => {
    expect(parseExecArgs(['production', '--only', 'A,B', '--only=C'])).toEqual({
      env: 'production',
      only: ['A', 'B', 'C'],
    })
    expect(parseExecArgs(['production'])).toEqual({ env: 'production', only: undefined })
  })

  test('refuses an empty list, an unknown option and a stray word', () => {
    expect(() => parseExecArgs(['production', '--only', ''])).toThrow(/--only/)
    expect(() => parseExecArgs(['production', '--only='])).toThrow(/--only/)
    expect(() => parseExecArgs(['production', '--only'])).toThrow(/--only/)
    expect(() => parseExecArgs(['production', '--only', '--other'])).toThrow(/--only/)
    expect(() => parseExecArgs(['production', '--onyl', 'A'])).toThrow(/--onyl/)
    expect(() => parseExecArgs(['production', 'A'])).toThrow(/"A"/)
    expect(() => parseExecArgs([])).toThrow(/environment/)
  })
})

describe('forwardedSignals', () => {
  test('SIGINT goes on to the child only when no terminal delivers it already', () => {
    expect(forwardedSignals(true)).toEqual(['SIGTERM', 'SIGHUP'])
    expect(forwardedSignals(false)).toEqual(['SIGTERM', 'SIGHUP', 'SIGINT'])
  })
})

describe('the first secret of a new project', () => {
  const PLACEHOLDER = '# add public keys here, comma-separated'
  const CLI = path.resolve(import.meta.dir, '../index.ts')
  const made: string[] = []
  afterEach(() => {
    for (const root of made.splice(0)) fs.rmSync(root, { recursive: true, force: true })
  })

  function newProject(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-first-secret-'))
    made.push(root)
    const res = Bun.spawnSync(['bun', CLI, 'init', 'testproj'], { cwd: root })
    expect(res.exitCode).toBe(0)
    return root
  }

  // Needs neither sops nor a relay: it stops before both.
  test('stops before asking for a value, saying how to make a key and where it goes', async () => {
    const root = newProject()
    const result = await runCli(root, [
      'secret',
      'request',
      'API_TOKEN',
      '--relay',
      'http://127.0.0.1:1',
    ])

    const said = result.stdout + result.stderr
    expect(result.exitCode).not.toBe(0)
    const line = said.split('\n').find((l) => l.includes('has no age public key yet'))!
    expect(line).toContain('age-keygen -o')
    expect(line).toContain('in place of the placeholder line in .sops.yaml')
    expect(said).not.toContain('unknown recipient type')
    expect(said).not.toContain('/channels/')
    expect(
      fs.existsSync(path.join(root, 'packages/infra/environments/production/secrets.yaml')),
    ).toBe(false)
  })

  test('the rule waits for a key until a public key replaces the placeholder', () => {
    const root = newProject()
    const config = path.join(root, '.sops.yaml')
    const secrets = path.join(root, 'packages/infra/environments/production/secrets.yaml')
    const template = fs.readFileSync(config, 'utf8')
    const waits = (line: string) => {
      fs.writeFileSync(config, template.replace(PLACEHOLDER, line))
      return awaitsAgeKey(config, secrets)
    }

    expect(template).toContain(PLACEHOLDER)
    expect(waits(PLACEHOLDER)).toBe(true)
    expect(waits('')).toBe(true)
    // A private key pasted by mistake is not a recipient either.
    expect(waits('AGE-SECRET-KEY-1EXAMPLE')).toBe(true)
    expect(waits('age1example,age1another')).toBe(false)
  })
})
