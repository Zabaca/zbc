import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { cloudflareStoredTokenModule } from '../../templates/infra/modules/cloudflare-stored-token'
import { cloudflareTokenModule } from '../../templates/infra/modules/cloudflare-token'
import { createTestContext } from '../../templates/infra/src/testing'
import type { ModuleInstance, PlanStep } from '../../templates/infra/src/types'
import { fakeInstance } from './fixtures'
import { planInstances } from './plan'

/** A plan of a minted token: read with the root, and no value made. */

const GROUPS = [
  { id: 'g-d1', name: 'D1 Read', scopes: ['com.cloudflare.api.account'] },
  { id: 'g-r2', name: 'Workers R2 Storage Read', scopes: ['com.cloudflare.api.account'] },
  { id: 'g-dns', name: 'DNS Read', scopes: ['com.cloudflare.api.account.zone'] },
]

const ok = (result: unknown) => Response.json({ success: true, result, errors: [] })

let tokens: any[]
let sent: string[]
const realFetch = globalThis.fetch
const realLog = console.log

beforeEach(() => {
  tokens = []
  sent = []
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const at = new URL(String(input)).pathname.replace('/client/v4', '')
    const method = init?.method ?? 'GET'
    sent.push(`${method} ${at}`)
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    if (at === '/accounts/acc/tokens/permission_groups') return ok(GROUPS)
    if (at === '/accounts/acc/tokens/verify') return ok({ id: 't1', status: 'active' })
    if (at === '/accounts/acc/tokens') {
      if (method === 'GET') return ok(tokens)
      tokens.push({ id: 't1', ...body })
      return ok({ id: 't1', value: 'minted-token-value' })
    }
    if (at === '/accounts/acc/tokens/t1') return ok({})
    if (at === '/accounts/acc/tokens/t1/value') return ok('rolled-token-value')
    throw new Error(`unstubbed: ${method} ${at}`)
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
  console.log = realLog
})

const SECRETS = { CLOUDFLARE_ROOT_TOKEN: 'root-token-value' }

const token = (config: Record<string, unknown> = {}) =>
  cloudflareTokenModule.instance({
    name: 'deploy-token',
    config: {
      accountId: 'acc',
      tokenName: 'deploy',
      permissions: ['D1 Read', 'DNS Read'],
      ...config,
    },
  })

const planned = (instances: ModuleInstance[], secrets: Record<string, string> = SECRETS) =>
  planInstances(instances, { secrets, projectRoot: '/zbc-test-project' })

const lines = (steps: PlanStep[]) => steps.map((step) => `${step.action} ${step.what}`)

const writes = () => sent.filter((request) => !request.startsWith('GET '))

async function apply(instance: ModuleInstance): Promise<void> {
  console.log = () => {}
  await instance._definition.apply(
    instance._definition.configSchema.parse(instance.config),
    createTestContext({ secrets: SECRETS }),
  )
  console.log = realLog
}

describe('a cloudflare-token plan', () => {
  test('a token that is not there is created, with reads only', async () => {
    const result = await planned([token()])

    expect(result.result).toBe('change')
    expect(lines(result.instances[0]!.steps)).toEqual(['create token "deploy"'])
    expect(writes()).toEqual([])
  })

  test('after an apply, only the roll every apply does is left', async () => {
    await apply(token())
    sent = []

    const result = await planned([token()])

    expect(result.instances[0]!.reason).toBeUndefined()
    expect(result.result).toBe('every-apply')
    expect(lines(result.instances[0]!.steps)).toEqual([
      'change token "deploy" value',
      'keep token "deploy" policies',
    ])
    expect(writes()).toEqual([])
    expect(JSON.stringify(result)).not.toContain('minted-token-value')
  })

  test('a permission added or gone is a difference, and apply makes it', async () => {
    await apply(token())

    const changed = token({ permissions: ['D1 Read', 'Workers R2 Storage Read'] })
    const result = await planned([changed])

    expect(result.result).toBe('change')
    expect(lines(result.instances[0]!.steps)).toEqual([
      'change token "deploy" value',
      'create permission "Workers R2 Storage Read" on the account',
      'delete permission "DNS Read" on every zone of the account',
    ])
  })

  test('what an apply leaves out of its update is not read as kept', async () => {
    const held: Array<[Record<string, unknown>, string]> = [
      [{ condition: { request_ip: { in: ['192.0.2.0/24'] } } }, 'an IP restriction'],
      [{ expires_on: '2027-01-01T00:00:00Z' }, 'an expiry'],
      [{ not_before: '2026-01-01T00:00:00Z' }, 'a start date'],
      [{ status: 'disabled' }, 'the status "disabled"'],
    ]
    for (const [field, said] of held) {
      tokens = []
      await apply(token())
      Object.assign(tokens[0], { status: 'active', condition: {} }, field)

      const result = await planned([token()])

      expect(result.result).toBe('unknown')
      expect(result.instances[0]!.steps.find((step) => step.action === 'unknown')!.why).toContain(
        said,
      )
    }
  })

  test('its id is handed on, and its value is said to exist only after an apply', async () => {
    await apply(token())
    const reader = fakeInstance('reader', {
      imports: [token()],
      plan: async (_config, ctx) => ({
        steps: [
          {
            action: 'keep',
            what: ctx.output({ from: 'deploy-token', output: 'tokenId' }, 'id'),
          },
          {
            action: 'keep',
            what: ctx.output({ from: 'deploy-token', output: 'tokenValue' }, 'value'),
          },
        ],
      }),
    })

    const result = await planned([token(), reader])

    expect(result.instances[1]!.reason).toContain('"tokenValue" of "deploy-token"')
  })
})

describe('a cloudflare-stored-token plan', () => {
  const stored = () =>
    cloudflareStoredTokenModule.instance({
      name: 'plan-token',
      config: {
        accountId: 'acc',
        tokenName: 'plan',
        permissions: ['D1 Read'],
        store: { tokenValue: 'CLOUDFLARE_PLAN_TOKEN' },
      },
    })

  test('a stored token that works is nothing to change', async () => {
    const result = await planned([stored()], { CLOUDFLARE_PLAN_TOKEN: 'stored-value' })

    expect(result.result).toBe('none')
    expect(sent).toEqual(['GET /accounts/acc/tokens/verify'])
  })

  test('one not minted yet is what an apply stops at', async () => {
    const result = await planned([stored()], {})

    expect(result.result).toBe('unknown')
    expect(result.instances[0]!.steps[0]!.why).toContain('is not minted')
    expect(result.instances[0]!.steps[0]!.applyFails).toBe(true)
    expect(result.instances[0]!.applyFails).toBe(true)
  })
})
