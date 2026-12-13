import { describe, expect, test } from 'bun:test'
import { generateKeyPair, SignJWT } from 'jose'
import { configFromEnv, createBroker, memoryStore, parseGithubRules } from '../src/broker'

/**
 * The Cloudflare root token held by the broker (ADR-0024), pinned against the real broker over its in-memory store and a stand-in for
 * Cloudflare's API. No deployed Worker and no real token is reached: the "root" is a literal, and the only `fetch` the broker makes is
 * the stand-in's. The engine's suite (`packages/cli/src/engine/key-broker.test.ts`) covers the same routes from the CLI's side.
 */

const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com'
const TEAM = 'team.example'
const AUD = 'aud-tag'
const GH_AUD = 'https://keys.example'
const ROOT = 'root-value-for-tests'
const APP_WORKFLOW = 'example-org/app/.github/workflows/production.yml@refs/heads/main'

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
const run = (claims: Record<string, unknown> = {}) =>
  sign(
    github.privateKey,
    {
      repository: 'example-org/app',
      ref: 'refs/heads/main',
      workflow_ref: APP_WORKFLOW,
      run_id: 1,
      ...claims,
    },
    GITHUB_ISSUER,
    GH_AUD,
  )

const ok = (result: unknown) => Response.json({ success: true, result })
const no = (status: number, message: string) =>
  Response.json({ success: false, errors: [{ code: 1000, message }], result: null }, { status })

/** Cloudflare's API as far as a root token is used on it: one account's tokens, and zones. */
function cloudflareAccount() {
  const tokens = new Map<string, { name: string }>()
  const calls: string[] = []
  const api = async (input: string, init?: RequestInit): Promise<Response> => {
    const asked = new URL(input)
    const route = asked.pathname.replace('/client/v4', '') + asked.search
    const method = init?.method ?? 'GET'
    calls.push(`${method} ${route}`)
    if (new Headers(init?.headers).get('authorization') !== `Bearer ${ROOT}`)
      return no(401, 'Invalid API Token')
    if (method === 'GET' && route === '/zones?name=example.com') return ok([{ id: 'zone-1' }])
    // Which token the root is: the id the broker must never write to.
    if (method === 'GET' && route === '/accounts/acct/tokens/verify') return ok({ id: 'r00t' })
    if (method === 'GET' && route === '/accounts/acct/tokens?per_page=5')
      return ok([...tokens].map(([id, token]) => ({ id, ...token })))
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

/** A broker as one is deployed: the app's production workflow on main may mint, its other runs may not, and another repository's run holds no rule for it. */
function holding(withRoot = true, held = ROOT) {
  const account = cloudflareAccount()
  const store = memoryStore()
  const broker = createBroker({
    store,
    config: {
      access: { teamDomain: TEAM, aud: AUD },
      github: {
        audience: GH_AUD,
        allow: [
          // The one workflow that mints is named, and comes first: the first rule a run matches is the one used.
          {
            claims: {
              repository: 'example-org/app',
              ref: 'refs/heads/main',
              workflow_ref: APP_WORKFLOW,
            },
            keys: ['production'],
            rootToken: true,
          },
          {
            claims: { repository: 'example-org/app', ref: 'refs/heads/main' },
            keys: ['production'],
          },
          { claims: { repository: 'example-org/app' }, keys: ['preview'] },
          {
            claims: { repository: 'example-org/other', ref: 'refs/heads/main' },
            keys: ['other-production'],
          },
        ],
      },
      ...(withRoot ? { rootToken: { accountId: 'acct', token: held } } : {}),
    },
    jwks: { access: async () => access.publicKey, github: async () => github.publicKey },
    fetch: account.api,
  })
  return { broker, account, store }
}

const call = async (
  b: ReturnType<typeof holding>['broker'],
  method: string,
  path: string,
  credential: 'person' | { run: Record<string, unknown> },
  body?: unknown,
) => {
  const headers: Record<string, string> =
    credential === 'person'
      ? { 'cf-access-jwt-assertion': await person() }
      : { authorization: `Bearer ${await run(credential.run)}` }
  const res = await b.fetch(
    new Request(`https://keys.example${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  )
  return { status: res.status, body: (await res.json()) as Record<string, any> }
}

const mint = { name: 'deploy', policies: [{ effect: 'allow' }] }

describe('the root token, held by the broker', () => {
  test('mints a token for a person, who is answered as Cloudflare answered; what changes a token is a line and no value is kept', async () => {
    const { broker, account, store } = holding()
    const made = await call(broker, 'POST', '/cloudflare/accounts/acct/tokens', 'person', mint)
    expect(made.status).toBe(200)
    expect(made.body).toEqual({
      success: true,
      result: { id: 'token-1', value: 'value-of-token-1' },
    })
    expect(account.tokens.get('token-1')).toEqual(mint)
    const listed = await call(
      broker,
      'GET',
      '/cloudflare/accounts/acct/tokens?per_page=5',
      'person',
    )
    expect(listed.status).toBe(200)
    expect(listed.body.success).toBe(true)
    expect(listed.body.result).toEqual([{ id: 'token-1', ...mint }])
    const gone = await call(broker, 'DELETE', '/cloudflare/accounts/acct/tokens/nope', 'person')
    expect(gone.status).toBe(404)
    expect(gone.body.errors[0].message).toBe('no such token')
    const log = await store.readLog(10)
    expect(log.map((entry) => `${entry.action} ${entry.detail}`)).toEqual([
      'root-token DELETE /accounts/acct/tokens/nope: 404',
      'root-token POST /accounts/acct/tokens: 200',
    ])
    // Not the root, and not a minted token's value.
    expect(JSON.stringify(log)).not.toContain('value-of')
    expect(JSON.stringify(log)).not.toContain(ROOT)
  })

  test('the root is in no answer: not on a refusal, not on a success, not in the log', async () => {
    const { broker, store } = holding()
    const answers = [
      await call(broker, 'POST', '/cloudflare/accounts/acct/tokens', 'person', mint),
      await call(broker, 'GET', '/cloudflare/user/tokens/verify', 'person'),
      await call(broker, 'GET', '/cloudflare/accounts/acct/tokens?per_page=5', { run: {} }),
      await call(broker, 'GET', '/keys', 'person'),
    ]
    expect(JSON.stringify([answers, await store.readLog(50)])).not.toContain(ROOT)
  })

  test('mints for a run only when its rule says so: the app’s main yes; its other runs and another repository’s no', async () => {
    const { broker, account } = holding()
    const main = await call(
      broker,
      'POST',
      '/ci/cloudflare/accounts/acct/tokens',
      { run: {} },
      mint,
    )
    expect(main.status).toBe(200)
    const pull = await call(
      broker,
      'POST',
      '/ci/cloudflare/accounts/acct/tokens',
      { run: { ref: 'refs/pull/7/merge' } },
      mint,
    )
    expect(pull.status).toBe(403)
    expect(pull.body.error).toContain('no rule mints tokens')
    const other = await call(
      broker,
      'POST',
      '/ci/cloudflare/accounts/acct/tokens',
      { run: { repository: 'example-org/other' } },
      mint,
    )
    expect(other.status).toBe(403)
    expect(other.body.error).toContain('no rule mints tokens')
    expect(account.tokens.size).toBe(1)
  })

  test('another workflow on the app’s main (or none claimed) opens its key but mints nothing', async () => {
    const { broker, account } = holding()
    const other = {
      run: { workflow_ref: 'example-org/app/.github/workflows/other.yml@refs/heads/main' },
    }
    const refused = await call(broker, 'POST', '/ci/cloudflare/accounts/acct/tokens', other, mint)
    expect(refused.status).toBe(403)
    expect(refused.body.error).toContain('no rule mints tokens')
    expect((await call(broker, 'GET', '/ci/keys', other)).status).toBe(200)
    expect(account.calls).toEqual([])
  })

  test('makes the token calls of its own account and a zone lookup, and no other', async () => {
    const { broker, account } = holding()
    expect(
      (await call(broker, 'GET', '/cloudflare/zones?name=example.com', 'person')).body.result,
    ).toEqual([{ id: 'zone-1' }])
    for (const [method, route] of [
      ['GET', '/cloudflare/accounts/other/tokens'],
      ['GET', '/cloudflare/accounts/acct/workers/scripts'],
      ['GET', '/cloudflare/accounts/acct/tokensandmore'],
      ['DELETE', '/cloudflare/zones/zone-1'],
      ['GET', '/cloudflare/user/tokens/verify'],
    ] as const) {
      const refused = await call(broker, method, route, 'person')
      expect(`${route} ${refused.status}`).toBe(`${route} 403`)
      expect(refused.body.error).toContain('not a call made with the root token')
    }
    expect(account.calls).toEqual(['GET /zones?name=example.com'])
  })

  test('changes any token but the root itself, whose new value it would be answering with', async () => {
    const { broker, account } = holding()
    for (const [method, route] of [
      ['PUT', '/cloudflare/accounts/acct/tokens/r00t/value'],
      ['PUT', '/cloudflare/accounts/acct/tokens/R00T/value'],
      ['PUT', '/cloudflare/accounts/acct/tokens/r00t'],
      ['DELETE', '/cloudflare/accounts/acct/tokens/r00t'],
      ['POST', '/cloudflare/accounts/acct/tokens/r00t/anything'],
    ] as const) {
      const refused = await call(broker, method, route, 'person', {})
      expect(`${method} ${route} ${refused.status}`).toBe(`${method} ${route} 403`)
      expect(refused.body.error).toContain('would change the root token itself')
    }
    // Nothing but the question of which token the root is reached Cloudflare, once.
    expect(account.calls).toEqual(['GET /accounts/acct/tokens/verify'])
    // Reading it shows its policies and no value, and another token is still changed.
    expect(
      (await call(broker, 'GET', '/cloudflare/accounts/acct/tokens/r00t', 'person')).status,
    ).toBe(404)
    expect(
      (await call(broker, 'DELETE', '/cloudflare/accounts/acct/tokens/other', 'person')).status,
    ).toBe(404)
    expect(account.calls.slice(1)).toEqual([
      'GET /accounts/acct/tokens/r00t',
      'DELETE /accounts/acct/tokens/other',
    ])
  })

  test('a run with the right to mint is held to the same: it cannot roll the root either', async () => {
    const { broker, account } = holding()
    const refused = await call(
      broker,
      'PUT',
      '/ci/cloudflare/accounts/acct/tokens/r00t/value',
      { run: {} },
      {},
    )
    expect(refused.status).toBe(403)
    expect(refused.body.error).toContain('would change the root token itself')
    expect(account.calls).toEqual(['GET /accounts/acct/tokens/verify'])
  })

  test('when Cloudflare will not say which token the root is, none is changed', async () => {
    const { broker, account } = holding(true, 'revoked')
    const refused = await call(broker, 'DELETE', '/cloudflare/accounts/acct/tokens/any', 'person')
    expect(refused.status).toBe(502)
    expect(refused.body.error).toContain('no token is changed')
    expect(account.calls).toEqual(['GET /accounts/acct/tokens/verify'])
  })

  test('a path that is not plainly a token path is not sent on', async () => {
    const { broker, account } = holding()
    for (const route of [
      '/cloudflare/accounts/acct/tokens/..%2F..%2Fworkers%2Fscripts',
      '/cloudflare/accounts/acct/tokens/a%2Fb',
      '/cloudflare/accounts/acct/tokens//x',
      '/cloudflare/accounts/acct/tokens/a.b',
      '/cloudflare/zones/zone-1',
    ]) {
      const refused = await call(broker, 'GET', route, 'person')
      expect(`${route} ${refused.status}`).toBe(`${route} 403`)
    }
    expect(account.calls).toEqual([])
  })

  test('a broker that holds none says so, and no call reaches Cloudflare', async () => {
    const { broker, account } = holding(false)
    expect((await call(broker, 'GET', '/cloudflare/accounts/acct/tokens', 'person')).status).toBe(
      501,
    )
    expect(account.calls).toEqual([])
  })

  test('no credential is refused before anything is made with the root', async () => {
    const { broker, account } = holding()
    const res = await broker.fetch(
      new Request('https://keys.example/cloudflare/accounts/acct/tokens', {
        method: 'POST',
        body: JSON.stringify(mint),
      }),
    )
    expect(res.status).toBe(401)
    expect(account.calls).toEqual([])
  })
})

describe('what the Worker is configured with', () => {
  const base = {
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    GITHUB_AUDIENCE: GH_AUD,
    GITHUB_ALLOW: JSON.stringify([
      {
        claims: { repository: 'example-org/app', ref: 'refs/heads/main' },
        keys: ['production'],
        rootToken: true,
      },
    ]),
  }

  test('the root and its account together make the root held; neither alone does the work', () => {
    expect(
      configFromEnv({ ...base, CLOUDFLARE_ACCOUNT_ID: 'acct', CLOUDFLARE_ROOT_TOKEN: ROOT })
        .rootToken,
    ).toEqual({ accountId: 'acct', token: ROOT })
    expect(configFromEnv({ ...base, CLOUDFLARE_ACCOUNT_ID: 'acct' }).rootToken).toBeUndefined()
    expect(() => configFromEnv({ ...base, CLOUDFLARE_ROOT_TOKEN: ROOT })).toThrow(
      'needs CLOUDFLARE_ACCOUNT_ID',
    )
  })

  test('a rule’s rootToken is true or false, and is kept only when true', () => {
    const [rule] = parseGithubRules(base.GITHUB_ALLOW)
    expect(rule?.rootToken).toBe(true)
    expect(
      parseGithubRules(JSON.stringify([{ claims: { repository: 'a/b' }, keys: ['k'] }]))[0],
    ).toEqual({ claims: { repository: 'a/b' }, keys: ['k'] })
    expect(() =>
      parseGithubRules(
        JSON.stringify([{ claims: { repository: 'a/b' }, keys: ['k'], rootToken: 'yes' }]),
      ),
    ).toThrow('"rootToken" is true or false')
  })
})
