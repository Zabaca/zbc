import { describe, expect, test } from 'bun:test'
import * as age from 'age-encryption'
import { generateKeyPair, SignJWT } from 'jose'
import { createBroker, memoryStore, RESTART_HEADER } from '../src/broker'
import worker from '../src/worker'

/**
 * The unwrap's `outside` count, the restore a person may make and a run may not, and the Worker's refusal of its internal paths, pinned
 * against the real broker over its in-memory store. No deployed Worker is reached: `memoryStore`'s restore stands in for the Durable
 * Object's.
 */

const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com'
const TEAM = 'team.example'
const AUD = 'aud-tag'
const GH_AUD = 'https://keys.example'

const access = await generateKeyPair('ES256')
const github = await generateKeyPair('ES256')

const sign = (key: CryptoKey, claims: Record<string, unknown>, issuer: string, audience: string) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: 'ES256' })
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(key)

const person = () =>
  sign(access.privateKey, { email: 'person@example.com' }, `https://${TEAM}`, AUD)
const run = () =>
  sign(
    github.privateKey,
    { repository: 'example-org/app', ref: 'refs/heads/main', run_id: 1 },
    GITHUB_ISSUER,
    GH_AUD,
  )

function broker() {
  return createBroker({
    store: memoryStore(),
    config: {
      access: { teamDomain: TEAM, aud: AUD },
      github: {
        audience: GH_AUD,
        allow: [{ claims: { repository: 'example-org/app' }, keys: ['production'] }],
      },
    },
    jwks: { access: async () => access.publicKey, github: async () => github.publicKey },
  })
}

const asPerson = async (method: string, path: string, body?: unknown) =>
  new Request(`https://keys.example${path}`, {
    method,
    headers: { 'cf-access-jwt-assertion': await person() },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
const asRun = async (method: string, path: string, body?: unknown) =>
  new Request(`https://keys.example${path}`, {
    method,
    headers: { authorization: `Bearer ${await run()}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

/** A sops-style data key encrypted to each recipient, as the `wrapped` entries an unwrap takes. */
async function wrapTo(recipients: string[]) {
  const dataKey = crypto.getRandomValues(new Uint8Array(32))
  const wrapped = []
  for (const recipient of recipients) {
    const enc = new age.Encrypter()
    enc.addRecipient(recipient)
    wrapped.push({ recipient, enc: age.armor.encode(await enc.encrypt(dataKey)) })
  }
  return wrapped
}

describe('unwrap says how many of the file’s recipients are not keys held here', () => {
  test('one broker key and one outside recipient: outside is 1', async () => {
    const b = broker()
    const made = (await (
      await b.fetch(await asPerson('POST', '/keys', { name: 'production' }))
    ).json()) as { recipient: string }
    const offline = await age.identityToRecipient(await age.generateIdentity())
    const res = await b.fetch(
      await asRun('POST', '/ci/unwrap', { wrapped: await wrapTo([made.recipient, offline]) }),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ key: 'production', outside: 1 })
  })

  test('only broker keys: outside is 0, which is when the CLI warns', async () => {
    const b = broker()
    const made = (await (
      await b.fetch(await asPerson('POST', '/keys', { name: 'production' }))
    ).json()) as { recipient: string }
    const res = await b.fetch(
      await asRun('POST', '/ci/unwrap', { wrapped: await wrapTo([made.recipient]) }),
    )
    expect(await res.json()).toMatchObject({ key: 'production', outside: 0 })
  })
})

describe('restore is a person’s, never a run’s', () => {
  test('a person reads a bookmark and restores to it: 200, the restart header, and a bookmark that undoes it', async () => {
    const b = broker()
    await b.fetch(await asPerson('POST', '/keys', { name: 'production' }))
    const { bookmark } = (await (await b.fetch(await asPerson('GET', '/bookmark'))).json()) as {
      bookmark: string
    }
    await b.fetch(await asPerson('POST', '/keys', { name: 'later' }))
    const res = await b.fetch(await asPerson('POST', '/restore', { bookmark }))
    expect(res.status).toBe(200)
    expect(res.headers.get(RESTART_HEADER)).toBe('1')
    const body = (await res.json()) as { restored: string; undo: string; entry: { action: string } }
    expect(body.restored).toBe(bookmark)
    expect(body.undo).not.toBe(bookmark)
    expect(body.entry.action).toBe('restore')
    // The key made after the bookmark is gone again.
    const keys = (await (await b.fetch(await asPerson('GET', '/keys'))).json()) as {
      keys: { name: string }[]
    }
    expect(keys.keys.map((k) => k.name)).toEqual(['production'])
  })

  for (const path of ['/bookmark', '/ci/bookmark']) {
    test(`a GitHub run is refused ${path}`, async () => {
      const res = await broker().fetch(await asRun('GET', path))
      expect(res.status).toBe(403)
    })
  }

  test('a GitHub run is refused /restore and /ci/restore, and no restart is asked for', async () => {
    const b = broker()
    for (const path of ['/restore', '/ci/restore']) {
      const res = await b.fetch(await asRun('POST', path, { bookmark: 'memory-1' }))
      expect(res.status).toBe(403)
      expect(res.headers.has(RESTART_HEADER)).toBe(false)
    }
  })

  test('no credential is refused, a bad body is 400, and an unknown bookmark is 400 and changes nothing', async () => {
    const b = broker()
    expect(
      (await b.fetch(new Request('https://keys.example/restore', { method: 'POST', body: '{}' })))
        .status,
    ).toBe(401)
    expect((await b.fetch(await asPerson('POST', '/restore', {}))).status).toBe(400)
    expect(
      (
        await b.fetch(
          await asPerson('POST', '/restore', { bookmark: 'x', at: '2020-01-01T00:00:00Z' }),
        )
      ).status,
    ).toBe(400)
    const unknown = await b.fetch(await asPerson('POST', '/restore', { bookmark: 'no-such-point' }))
    expect(unknown.status).toBe(400)
    expect(unknown.headers.has(RESTART_HEADER)).toBe(false)
  })
})

describe('the Worker refuses the two internal paths from outside', () => {
  test('/__restart, /__log and their /ci forms never reach the Durable Object', async () => {
    const reached: string[] = []
    const env = {
      KEYS: {
        idFromName: () => 'id',
        get: () => ({
          fetch: async (req: Request) => {
            reached.push(new URL(req.url).pathname)
            return new Response('{}')
          },
        }),
      },
    } as never
    for (const path of [
      '/__restart',
      '/__log',
      '/ci/__restart',
      '/ci/__log',
      '/__anything',
      '/./__restart',
      '/ci/./__log',
    ]) {
      const res = await worker.fetch(
        new Request(`https://keys.example${path}`, { method: 'POST', body: '{}' }),
        env,
      )
      expect(res.status).toBe(404)
    }
    expect(reached).toEqual([])
    // A path that merely contains the text is an ordinary request.
    await worker.fetch(new Request('https://keys.example/keys'), env)
    expect(reached).toEqual(['/keys'])
  })
})
