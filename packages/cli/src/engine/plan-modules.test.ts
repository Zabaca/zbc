import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { cloudflareModule } from '../../templates/infra/modules/cloudflare'
import { cloudflareAccessModule } from '../../templates/infra/modules/cloudflare-access'
import { cloudflareEmailModule } from '../../templates/infra/modules/cloudflare-email'
import { cloudflareZoneModule } from '../../templates/infra/modules/cloudflare-zone'
import { r2Module } from '../../templates/infra/modules/r2'
import { createTestContext } from '../../templates/infra/src/testing'
import type { ModuleInstance, PlanStep } from '../../templates/infra/src/types'
import { describePlan, jsonPlan } from '../commands/plan'
import { fakeInstance } from './fixtures'
import { type EnvironmentPlan, planInstances } from './plan'

/**
 * Every module with a plan, over one Cloudflare that keeps what is written to
 * it: planning sends only reads, and an apply then does what the plan said.
 */

const ZONE = 'z'.repeat(32)
const AUD = 'a'.repeat(64)
const SECRETS = { CLOUDFLARE_API_TOKEN: 'deploy-token-value', API_KEY: 'worker-secret-value' }

interface Cloudflare {
  records: any[]
  settings: Record<string, string>
  buckets: string[]
  lifecycle: any[]
  sending: any[]
  routing: boolean
  rules: any[]
  catchAll: any
  apps: any[]
  policies: any[]
  providers: any[]
  /** The Worker's secret names, and the account's custom domains. */
  secrets: string[]
  domains: Array<{ id: string; hostname: string; service: string }>
  /** Every request that was not a read, as `METHOD /path`. */
  writes: string[]
  /** Paths a read of which fails. */
  broken: string[]
  /** Access permissions the reading token lacks: `apps`, `policies`, `idps`, `tokens`. */
  lacks: string[]
  /** Buckets the account's list leaves out. */
  hidden?: string[]
  /** An answer of the applications probe that is neither a yes nor a refusal. */
  odd?: () => Response
}

let cloudflare: Cloudflare
let projectRoot: string
const realFetch = globalThis.fetch
const realLog = console.log
const planToken = process.env.CLOUDFLARE_PLAN_TOKEN

function answer(result: unknown, status = 200, errors: unknown[] = []): Response {
  return new Response(JSON.stringify({ success: status < 400, result, errors }), { status })
}

function route(method: string, url: URL, body: any): Response {
  const at = url.pathname.replace('/client/v4', '')
  const state = cloudflare
  const id = () => `id-${state.writes.length}`
  if (method !== 'GET') state.writes.push(`${method} ${at}`)
  if (state.broken.some((part) => at.includes(part))) {
    return answer(null, 500, [{ code: 1000, message: 'try later' }])
  }

  if (at === '/zones') return answer([{ id: ZONE, name: 'example.com', account: { id: 'acc' } }])
  if (at === `/zones/${ZONE}`) return answer({ id: ZONE, name: 'example.com' })
  if (at === `/zones/${ZONE}/dns_records`) {
    if (method === 'GET') return answer(state.records)
    state.records.push({ id: id(), ...body })
    return answer({})
  }
  if (at.startsWith(`/zones/${ZONE}/dns_records/`)) {
    const record = at.split('/').pop()
    state.records = state.records.filter((each) => each.id !== record)
    if (method !== 'DELETE') state.records.push({ id: record, ...body })
    return answer({})
  }
  if (at === `/zones/${ZONE}/settings`) {
    return answer(
      Object.entries(state.settings).map(([key, value]) => ({ id: key, value, editable: true })),
    )
  }
  if (at.startsWith(`/zones/${ZONE}/settings/`)) {
    state.settings[at.split('/').pop()!] = body.value
    return answer({})
  }

  const email = `/zones/${ZONE}/email`
  if (at === `${email}/sending/subdomains`) {
    if (method === 'GET') return answer(state.sending)
    state.sending.push({ name: body.name, tag: 't1' })
    return answer(state.sending.at(-1))
  }
  if (at.startsWith(`${email}/sending/subdomains/`)) return answer([])
  if (at === `${email}/routing`) return answer({ enabled: state.routing })
  if (at === `${email}/routing/enable`) {
    state.routing = true
    return answer({})
  }
  if (at === `${email}/routing/dns`) return answer([])
  if (at === `${email}/routing/rules/catch_all`) {
    if (method === 'PUT') state.catchAll = body
    return answer(state.catchAll)
  }
  if (at === `${email}/routing/rules`) {
    if (method === 'GET') return answer(state.rules)
    state.rules.push({ id: id(), ...body })
    return answer({})
  }
  if (at === '/accounts/acc/email/routing/addresses') {
    return answer([{ email: 'me@example.org', verified: '2026-01-01' }])
  }

  const buckets = '/accounts/acc/r2/buckets'
  if (at === buckets) {
    const shown = state.buckets.filter(
      (name) => !state.lacks.includes('r2') && !state.hidden?.includes(name),
    )
    if (method === 'GET') return answer({ buckets: shown.map((name) => ({ name })) })
    state.buckets.push(body.name)
    return answer({})
  }
  if (at === `${buckets}/files`) {
    if (state.lacks.includes('r2')) {
      return answer(null, 403, [{ code: 10000, message: 'Authentication error' }])
    }
    return state.buckets.includes('files')
      ? answer({ name: 'files' })
      : answer(null, 404, [{ code: 10006 }])
  }
  if (at === `${buckets}/files/lifecycle`) {
    if (method === 'PUT') state.lifecycle = body.rules
    return answer({ rules: state.lifecycle })
  }

  const access = '/accounts/acc/access'
  // As Cloudflare does it: a list the token may not read answers an empty
  // success, and a few other reads are refused.
  const refused = () => answer(null, 403, [{ code: 10000, message: 'Authentication error' }])
  const lacks = (permission: string) => state.lacks.includes(permission)
  if (at === `${access}/apps/ca`) {
    if (state.odd) return state.odd()
    return lacks('apps') ? refused() : answer([])
  }
  const probed = at.match(/\/access\/(policies|identity_providers|service_tokens)\/ffffffff-/)
  if (probed) {
    const permission = { policies: 'policies', identity_providers: 'idps' }[probed[1]!] ?? 'tokens'
    return lacks(permission) ? refused() : answer(null, 404, [{ code: 12135 }])
  }
  if (at === `${access}/service_tokens`) return answer([])
  if (at === `${access}/apps` && lacks('apps')) return answer([])
  if (at === `${access}/apps/app-1/policies` && lacks('policies')) return answer([])
  if (at === `${access}/organizations`) return answer({ auth_domain: '', name: '' })
  if (at === `${access}/identity_providers`) return answer(lacks('idps') ? [] : state.providers)
  if (at === `${access}/apps`) {
    if (method === 'GET') return answer(state.apps)
    state.apps.push({ id: 'app-1', aud: AUD, ...body })
    return answer(state.apps.at(-1))
  }
  if (at === `${access}/apps/app-1`) return answer(state.apps[0])
  if (at === `${access}/apps/app-1/policies`) {
    if (method === 'GET') return answer(state.policies)
    state.policies.push({ id: id(), ...body })
    return answer(state.policies.at(-1))
  }
  if (at.startsWith(`${access}/apps/app-1/policies/`)) return answer({})

  const workers = '/accounts/acc/workers'
  if (at === `${workers}/services/api`) return answer({ id: 'api' })
  if (at === `${workers}/services/api/environments/production/routes`) {
    return answer([{ pattern: 'old.example.com/*' }])
  }
  if (at === `${workers}/scripts/api/secrets`) {
    return answer(state.secrets.map((name) => ({ name })))
  }
  if (at === `${workers}/domains`) return answer(state.domains)
  throw new Error(`unstubbed: ${method} ${at}`)
}

beforeEach(() => {
  delete process.env.CLOUDFLARE_PLAN_TOKEN
  cloudflare = {
    records: [
      {
        id: 'r-www',
        type: 'CNAME',
        name: 'www.example.com',
        content: 'example.com',
        ttl: 1,
        proxied: false,
      },
      { id: 'r-old', type: 'TXT', name: 'example.com', content: 'gone', ttl: 1 },
    ],
    settings: { ssl: 'flexible' },
    buckets: [],
    lifecycle: [],
    sending: [],
    routing: false,
    rules: [],
    catchAll: { actions: [{ type: 'drop' }], enabled: false, name: '' },
    apps: [],
    policies: [],
    providers: [{ type: 'onetimepin' }],
    secrets: ['LEFT_BEHIND'],
    domains: [],
    writes: [],
    broken: [],
    lacks: [],
  }
  globalThis.fetch = (async (input: any, init?: RequestInit) =>
    route(
      init?.method ?? 'GET',
      new URL(String(input)),
      init?.body ? JSON.parse(String(init.body)) : undefined,
    )) as typeof fetch
  projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-plan-modules-'))
  fs.mkdirSync(path.join(projectRoot, 'app'))
  fs.writeFileSync(path.join(projectRoot, 'app/wrangler.jsonc'), '{ "name": "api" }')
})

afterEach(() => {
  globalThis.fetch = realFetch
  console.log = realLog
  if (planToken !== undefined) process.env.CLOUDFLARE_PLAN_TOKEN = planToken
  fs.rmSync(projectRoot, { recursive: true, force: true })
})

/** The environment: a token only an apply mints, and each module behind it. */
function environment() {
  const token = fakeInstance('deploy-token', {
    plan: async () => ({ steps: [{ action: 'keep', what: 'token' }] }),
  })
  const zone = cloudflareZoneModule.instance({
    name: 'zone',
    imports: [token],
    config: {
      accountId: 'acc',
      zone: 'example.com',
      apiToken: { from: 'deploy-token', output: 'tokenValue' },
      records: [
        { type: 'A', name: '@', content: '192.0.2.1', proxied: false },
        { type: 'CNAME', name: 'www', content: 'example.com', proxied: true },
      ],
      settings: { ssl: 'strict' },
      allowDelete: true,
    },
  })
  const email = cloudflareEmailModule.instance({
    name: 'email',
    imports: [zone],
    config: {
      accountId: 'acc',
      zoneId: { from: 'zone', output: 'zoneId' },
      domain: 'example.com',
      enableRouting: true,
      addresses: [{ localPart: 'hi', action: 'forward', destination: 'me@example.org' }],
      catchAll: { action: 'drop' },
    },
  })
  const bucket = r2Module.instance({
    name: 'bucket',
    config: {
      accountId: 'acc',
      bucketName: 'files',
      lifecycle: [{ id: 'expire', deleteAfterDays: 7 }],
    },
  })
  const access = cloudflareAccessModule.instance({
    name: 'admin',
    config: {
      accountId: 'acc',
      apiToken: { secret: 'CLOUDFLARE_API_TOKEN' },
      name: 'admin',
      domain: 'admin.example.com',
      emails: ['someone@example.com'],
    },
  })
  const worker = cloudflareModule.instance({
    name: 'api',
    imports: [zone],
    config: {
      workdir: 'app',
      accountId: 'acc',
      workerSecrets: ['API_KEY'],
      routes: [{ pattern: 'api.example.com/*', zoneName: { from: 'zone', output: 'zoneName' } }],
    },
  })
  return { token, zone, email, bucket, access, worker }
}

const planned = (instances: ModuleInstance[]): Promise<EnvironmentPlan> =>
  planInstances(instances, { secrets: SECRETS, projectRoot })

const stepsOf = (result: EnvironmentPlan, name: string): PlanStep[] =>
  result.instances.find((each) => each.name === name)!.steps

const changes = (result: EnvironmentPlan, name: string): string[] =>
  stepsOf(result, name)
    .filter((step) => step.action !== 'keep')
    .map((step) => `${step.action} ${step.what}`)

describe('planning every covered module', () => {
  test('sends nothing that is not a read, and says what would change', async () => {
    const result = await planned(Object.values(environment()))

    expect(cloudflare.writes).toEqual([])
    for (const instance of result.instances) {
      expect([instance.name, instance.reason]).toEqual([instance.name, undefined])
    }
    expect(changes(result, 'zone')).toEqual([
      'create A example.com',
      'change CNAME www.example.com',
      'delete TXT example.com',
      'change setting ssl',
    ])
    expect(changes(result, 'email')).toEqual([
      'create sending from example.com',
      'change Email Routing on the zone',
      'create rule for hi@example.com',
      'change catch-all',
    ])
    expect(changes(result, 'bucket')).toEqual([
      'create bucket files',
      'create lifecycle rule expire',
    ])
    expect(changes(result, 'admin')).toEqual([
      'create application "admin" on admin.example.com',
      'create policy "allowed people"',
    ])
    expect(changes(result, 'api')).toEqual([
      'redeploy Worker api',
      'create route api.example.com/*',
      'delete route old.example.com/*',
      'create secret API_KEY',
    ])
    expect(result.result).toBe('change')
    const text = describePlan('production', result)
    expect(text).not.toContain(SECRETS.API_KEY)
    expect(text).not.toContain(SECRETS.CLOUDFLARE_API_TOKEN)
  })

  test('says what a hidden name means, and only when something was hidden', async () => {
    const access = () => environment().access
    const shown = describePlan('production', await planned([access()]))
    const hidden = describePlan(
      'production',
      // A plain name kept among the secrets, as a bucket's name can be.
      await planInstances([access()], {
        secrets: { ...SECRETS, BUCKET_NAME: 'admin.example.com' },
        projectRoot,
      }),
    )

    expect(shown).not.toContain('[redacted]')
    expect(hidden).not.toContain('admin.example.com')
    expect(hidden).toContain('application "admin" on [redacted]')
    expect(hidden).toContain('text equal to a value in secrets.yaml')
    const secrets = { ...SECRETS, BUCKET_NAME: 'admin.example.com' }
    const json = async (held: Record<string, string>) =>
      JSON.parse(
        jsonPlan('production', await planInstances([access()], { secrets: held, projectRoot })),
      )
    expect((await json(secrets)).redacted).toContain('text equal to a value in secrets.yaml')
    expect((await json(SECRETS)).redacted).toBeUndefined()
  })

  test('says which credential stood in for the one only an apply mints', async () => {
    const result = await planned(Object.values(environment()))

    expect(stepsOf(result, 'zone')[0]).toEqual({
      action: 'keep',
      what: 'credential',
      why: "read with CLOUDFLARE_API_TOKEN, not the apply's",
    })
  })

  test('a read that failed is not no change', async () => {
    cloudflare.broken = ['/r2/buckets', '/workers/scripts/api/secrets']

    const result = await planned(Object.values(environment()))

    expect(result.instances.find((each) => each.name === 'bucket')).toMatchObject({
      status: 'unknown',
      reason: expect.stringContaining('try later'),
    })
    const api = stepsOf(result, 'api')
    expect(api.map((step) => `${step.action} ${step.what}`)).toContain('unknown secrets')
    expect(api.map((step) => `${step.action} ${step.what}`)).toContain('redeploy Worker api')
    expect(result.result).toBe('unknown')
  })

  test('an apply then does what the plan said, and the next plan finds nothing', async () => {
    const { token, zone, email, bucket, access } = environment()
    const instances = [token, zone, email, bucket, access]
    const before = await planned(instances)
    expect(before.result).toBe('change')

    console.log = () => {}
    const imports: Record<string, unknown> = { 'deploy-token': { tokenValue: 'minted' } }
    for (const instance of [zone, email, bucket, access]) {
      imports[instance.name] = await instance._definition.apply(
        instance._definition.configSchema.parse(instance.config),
        createTestContext({ secrets: SECRETS, imports, projectRoot }),
      )
    }

    expect(cloudflare.writes.toSorted()).toEqual(
      [
        // zone: create the A record, change the CNAME, delete the TXT, set ssl
        `POST /zones/${ZONE}/dns_records`,
        `PATCH /zones/${ZONE}/dns_records/r-www`,
        `DELETE /zones/${ZONE}/dns_records/r-old`,
        `PATCH /zones/${ZONE}/settings/ssl`,
        // email
        `POST /zones/${ZONE}/email/sending/subdomains`,
        `POST /zones/${ZONE}/email/routing/enable`,
        `POST /zones/${ZONE}/email/routing/rules`,
        `PUT /zones/${ZONE}/email/routing/rules/catch_all`,
        // bucket
        'POST /accounts/acc/r2/buckets',
        'PUT /accounts/acc/r2/buckets/files/lifecycle',
        // access
        'POST /accounts/acc/access/apps',
        'POST /accounts/acc/access/apps/app-1/policies',
      ].toSorted(),
    )

    const after = await planned(instances)
    for (const instance of after.instances) {
      expect([instance.name, instance.status, instance.reason]).toEqual([
        instance.name,
        'none',
        undefined,
      ])
    }
  })
})

describe('what a plan must not read as unchanged', () => {
  const worker = (config: Record<string, unknown> = {}) =>
    cloudflareModule.instance({
      name: 'api',
      config: { workdir: 'app', accountId: 'acc', ...config },
    })
  const write = (file: string, content: unknown) => {
    const to = path.join(projectRoot, 'app', file)
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.writeFileSync(to, JSON.stringify(content))
  }
  const ownDomain = { routes: [{ pattern: 'old.example.com', custom_domain: true }] }

  test('the config a build wrote is the one read, as apply reads it', async () => {
    cloudflare.domains = [{ id: 'd1', hostname: 'old.example.com', service: 'api' }]
    // The source still declares the domain; what was built, and deploys, does not.
    write('wrangler.jsonc', { name: 'api', ...ownDomain })
    write('dist/wrangler.json', { name: 'api' })
    write('.wrangler/deploy/config.json', { configPath: '../../dist/wrangler.json' })

    const result = await planned([worker({ pruneCustomDomains: true })])

    expect(changes(result, 'api')).toContain('delete custom domain old.example.com')
  })

  test('with `build`, routes and domains are not told', async () => {
    write('wrangler.jsonc', { name: 'api', ...ownDomain })

    const result = await planned([
      worker({ build: { command: 'true' }, pruneCustomDomains: true, routes: ['a.example.com/*'] }),
    ])

    expect(result.result).toBe('unknown')
    expect(changes(result, 'api')).toContain('unknown routes and custom domains')
    expect(changes(result, 'api').join()).not.toContain('a.example.com')
    // An apply runs the build, so no line says it is left as it is.
    expect(changes(result, 'api')).not.toContain('keep build')
    const redeploy = stepsOf(result, 'api').find((step) => step.what === 'Worker api')
    expect(redeploy!.why).toContain('builds')
  })

  test('a redeploy and a secret sent again are what every apply does, and say what is not compared', async () => {
    cloudflare.secrets = ['API_KEY']

    const result = await planned([worker({ workerSecrets: ['API_KEY'] })])

    expect(result.result).toBe('every-apply')
    const redeploy = stepsOf(result, 'api').find((step) => step.what === 'Worker api')
    const secret = stepsOf(result, 'api').find((step) => step.what === 'secret API_KEY')
    expect(redeploy).toMatchObject({ action: 'redeploy', every: true })
    expect(redeploy!.why).toContain(
      'vars, bindings, crons and Durable Object migrations are not compared',
    )
    expect(secret).toMatchObject({ action: 'change', what: 'secret API_KEY', every: true })
  })

  const applied = async (instance: ModuleInstance, imports: Record<string, unknown> = {}) => {
    console.log = () => {}
    await instance._definition.apply(
      instance._definition.configSchema.parse(instance.config),
      createTestContext({ secrets: SECRETS, imports, projectRoot }),
    )
  }

  test('a routing rule that kept its name and lost its address is rewritten', async () => {
    const { token, zone, email } = environment()
    await applied(email, { zone: { zoneId: ZONE } })
    cloudflare.rules[0].matchers = [{ type: 'literal', field: 'to', value: 'other@example.com' }]

    const result = await planned([token, zone, email])

    const rule = stepsOf(result, 'email').find((step) => step.what === 'rule for hi@example.com')
    expect(rule).toMatchObject({ action: 'change' })
    expect(rule!.from).toContain('other@example.com')
    expect(rule!.to).toContain('to hi@example.com')
  })

  test('what was set on an Access application and is not declared may be reset', async () => {
    const { access } = environment()
    await applied(access)
    cloudflare.apps[0].allowed_idps = ['idp-1']

    const result = await planned([access])

    expect(result.result).toBe('unknown')
    expect(changes(result, 'admin')).toEqual([
      'unknown application "admin" on admin.example.com: allowed_idps',
    ])
  })
})

describe('an Access list that answers empty to a token that may not read it', () => {
  const guarded = () =>
    cloudflareAccessModule.instance({
      name: 'admin',
      config: {
        accountId: 'acc',
        apiToken: { secret: 'CLOUDFLARE_API_TOKEN' },
        name: 'admin',
        domain: 'admin.example.com',
        emails: ['someone@example.com'],
        identityProviders: ['onetimepin'],
        serviceTokenName: 'robot',
        serviceTokenHeldElsewhere: true,
      },
    })

  test('is not proof that anything is to be created', async () => {
    cloudflare.lacks = ['apps', 'policies', 'idps', 'tokens']

    const result = await planned([guarded()])

    expect(changes(result, 'admin')).toEqual([
      'unknown sign-in method onetimepin',
      'unknown application "admin" on admin.example.com',
      'unknown service token "robot"',
      'unknown policy "allowed people"',
      'unknown policy "robot service token"',
    ])
    const why = stepsOf(result, 'admin').map((step) => step.why ?? '')
    expect(why.join('\n')).toContain('"Access: Apps and Policies Read"')
    expect(why.join('\n')).toContain('"Access: Identity Providers Read"')
    expect(why.join('\n')).toContain('"Access: Service Tokens Read"')
    expect(result.result).toBe('unknown')
  })

  test('is proof once a read that does refuse has answered', async () => {
    cloudflare.providers = []
    const instance = cloudflareAccessModule.instance({
      name: 'admin',
      config: {
        accountId: 'acc',
        apiToken: { secret: 'CLOUDFLARE_API_TOKEN' },
        name: 'admin',
        domain: 'admin.example.com',
        emails: ['someone@example.com'],
        identityProviders: ['onetimepin'],
      },
    })

    const result = await planned([instance])

    expect(changes(result, 'admin')).toEqual([
      'create sign-in method onetimepin',
      'create application "admin" on admin.example.com',
      'create policy "allowed people"',
    ])
  })

  test('a service token that is truly absent still says an apply would fail', async () => {
    const result = await planned([guarded()])

    expect(result.instances[0]).toMatchObject({
      status: 'unknown',
      reason: expect.stringContaining('does not exist yet'),
    })
  })

  test('policies are not to be created where only the application can be read', async () => {
    const instance = environment().access
    console.log = () => {}
    await instance._definition.apply(
      instance._definition.configSchema.parse(instance.config),
      createTestContext({ secrets: SECRETS, projectRoot }),
    )
    console.log = realLog
    // Seen by its application grant alone: the list of policies is still empty.
    cloudflare.lacks = ['policies']

    const result = await planned([instance])

    expect(changes(result, 'admin')).toEqual(['unknown policy "allowed people"'])
  })

  test('only a clear answer of the read says there is none', async () => {
    for (const odd of [
      () => Response.json({ success: true, errors: [], result: {} }),
      () => Response.json({ success: true, errors: [], result: null }),
      () => Response.json({ success: false, errors: [], result: null }),
      () => new Response('<html>', { status: 200 }),
      () => new Response('<html>', { status: 404 }),
      () => Response.json({ success: false, errors: [{ code: 7000 }] }, { status: 400 }),
      // A coded 404 that is not "not found": no such route, no such application.
      () => Response.json({ success: false, errors: [{ code: 7003 }] }, { status: 404 }),
    ]) {
      cloudflare.odd = odd

      const result = await planned([environment().access])

      expect(changes(result, 'admin')).toEqual([
        'unknown application "admin" on admin.example.com',
        'unknown policy "allowed people"',
      ])
    }
  })

  test('by id, only Cloudflare’s "not found" says there is none', async () => {
    cloudflare.providers = []
    const instance = cloudflareAccessModule.instance({
      name: 'admin',
      config: {
        accountId: 'acc',
        apiToken: { secret: 'CLOUDFLARE_API_TOKEN' },
        name: 'admin',
        domain: 'admin.example.com',
        emails: ['someone@example.com'],
        identityProviders: ['onetimepin'],
      },
    })
    const stubbed = globalThis.fetch
    for (const code of [7003, 11021, 12135]) {
      globalThis.fetch = (async (input: any, init?: RequestInit) =>
        new URL(String(input)).pathname.includes('/identity_providers/ffffffff-')
          ? answer(null, 404, [{ code }])
          : stubbed(input, init)) as typeof fetch

      const result = await planned([instance])

      expect(changes(result, 'admin')).toContain(
        `${code === 12135 ? 'create' : 'unknown'} sign-in method onetimepin`,
      )
    }
  })

  test('a server failing that read says neither, and the instance cannot be told', async () => {
    cloudflare.odd = () => new Response('<html>', { status: 500 })

    const result = await planned([environment().access])

    expect(result.instances[0]).toMatchObject({ status: 'unknown' })
    expect(changes(result, 'admin')).toEqual([])
  })

  test('a bucket not listed is asked for by name', async () => {
    const bucket = async () => {
      const result = await planned([environment().bucket])
      return result.instances[0]!.steps.map((step) => `${step.action} ${step.what}`)
    }

    expect(await bucket()).toContain('create bucket files')
    cloudflare.hidden = ['files']
    cloudflare.buckets = ['files']
    expect(await bucket()).toContain('keep bucket files')
    cloudflare.lacks = ['r2']
    expect(await bucket()).toEqual(['unknown bucket files'])
  })

  test('a "create" no read by name can check says so on its line', async () => {
    cloudflare.domains = []
    const { token, email, worker, zone } = environment()

    const result = await planned([token, zone, email, worker])

    const said = result.instances
      .flatMap((each) => each.steps)
      .filter((step) => step.why?.startsWith('none listed'))
      .map((step) => step.what)
    expect(said).toContain('sending from example.com')
    expect(said).toContain('route api.example.com/*')
  })
})

/**
 * A project can hold today's modules beside an older or edited
 * `cloudflare-api`: `zbc update` keeps a module the project changed.
 */
describe('beside a cloudflare-api from before plan', () => {
  const TEMPLATES = path.join(import.meta.dir, '../../templates/infra')

  /** Vendor the engine and the modules, with the plan helpers cut off. */
  function vendored(): string {
    const root = path.join(projectRoot, 'infra')
    for (const part of ['src', 'modules']) {
      fs.cpSync(path.join(TEMPLATES, part), path.join(root, part), { recursive: true })
    }
    const library = path.join(root, 'modules/cloudflare-api/index.ts')
    const source = fs.readFileSync(library, 'utf8')
    const cut = source.indexOf('// ── Reading for a plan')
    expect(cut).toBeGreaterThan(0)
    fs.writeFileSync(library, source.slice(0, cut))
    fs.mkdirSync(path.join(root, 'node_modules'))
    fs.symlinkSync(
      path.dirname(require.resolve('zod/package.json')),
      path.join(root, 'node_modules/zod'),
    )
    return root
  }

  test('every module still loads, so apply is untouched, and plan says it cannot tell', async () => {
    const root = vendored()
    const load = async (name: string) =>
      Object.values(await import(path.join(root, 'modules', name, 'index.ts'))).find(
        (value: any) => typeof value?.instance === 'function',
      ) as typeof r2Module

    for (const name of ['cloudflare-zone', 'cloudflare-email', 'cloudflare-access', 'd1']) {
      expect(await load(name)).toBeDefined()
    }
    const bucket = (await load('r2')).instance({
      name: 'bucket',
      config: { accountId: 'acc', bucketName: 'files' },
    })

    const result = await planned([bucket])

    expect(result.result).toBe('unknown')
    expect(result.instances[0]!.reason).toContain('planTokenFor')
  })

  test('the Worker module needs no sibling at all', () => {
    const source = fs.readFileSync(path.join(TEMPLATES, 'modules/cloudflare/index.ts'), 'utf8')
    expect(source).not.toMatch(/from '\.\.\/[a-z]/)
  })
})
