import { afterEach, describe, expect, test } from 'bun:test'
import { z } from 'zod'
import type { ModuleInstance, PlanStep } from '../../templates/infra/src/types'
import { fakeInstance } from './fixtures'
import { planInstances } from './plan'

const realFetch = globalThis.fetch
const realWrite = process.stderr.write

afterEach(() => {
  globalThis.fetch = realFetch
  process.stderr.write = realWrite
})

const plan = (instances: ModuleInstance[], opts: { target?: string; secrets?: any } = {}) =>
  planInstances(instances, {
    secrets: opts.secrets ?? {},
    projectRoot: '/zbc-test-project',
    target: opts.target,
  })

const answering = (steps: PlanStep[], outputs?: Record<string, unknown>) => ({
  plan: async () => ({ steps, outputs }),
})

const mustNotRun = {
  apply: async (): Promise<never> => {
    throw new Error('plan ran apply')
  },
  destroy: async (): Promise<never> => {
    throw new Error('plan ran destroy')
  },
}

const CREATE: PlanStep = { action: 'create', what: 'thing' }
const KEEP: PlanStep = { action: 'keep', what: 'thing' }

describe('the environment', () => {
  test('is planned in apply order, and runs no apply', async () => {
    const zone = fakeInstance('zone', { ...answering([CREATE]), apply: mustNotRun.apply })
    const site = fakeInstance('site', { ...answering([KEEP]), imports: [zone] })

    const result = await plan([site, zone])

    expect(result.instances.map((each) => [each.name, each.status])).toEqual([
      ['zone', 'change'],
      ['site', 'none'],
    ])
    expect(result.result).toBe('change')
  })

  test('one instance is planned with its imports and nothing else', async () => {
    const zone = fakeInstance('zone', answering([KEEP]))
    const site = fakeInstance('site', { ...answering([KEEP]), imports: [zone] })
    const other = fakeInstance('other', answering([CREATE]))

    const result = await plan([other, site, zone], { target: 'site' })

    expect(result.instances.map((each) => each.name)).toEqual(['zone', 'site'])
    expect(result.result).toBe('none')
  })

  test('refuses what apply refuses', async () => {
    await expect(plan([fakeInstance('a', answering([]))], { target: 'b' })).rejects.toThrow(
      'not found',
    )
  })

  test('an ephemeral instance is destroyed and made again, unasked', async () => {
    const scratch = fakeInstance('scratch', {
      ...mustNotRun,
      plan: async () => {
        throw new Error('asked')
      },
      ephemeral: true,
    })

    const [only] = (await plan([scratch])).instances

    expect(only!.steps.map((step) => step.action)).toEqual(['delete', 'create'])
    // It deletes, every time, and that is what a script must not wave through.
    expect(only!.status).toBe('change')
    expect(only!.steps.every((step) => step.every)).toBe(true)
  })

  test('a step an apply would fail at is never "nothing would change"', async () => {
    const stuck = fakeInstance('stuck', answering([{ ...KEEP, applyFails: true }]))

    const result = await plan([stuck])

    expect(result.result).toBe('unknown')
    expect(result.instances[0]!.applyFails).toBe(true)
  })

  test('a delete is a change however often it is made', async () => {
    const wipes = fakeInstance(
      'wipes',
      answering([{ action: 'delete', what: 'thing', every: true }]),
    )

    expect((await plan([wipes])).result).toBe('change')
  })

  test('an ephemeral instance with a config apply refuses is not planned as made', async () => {
    const scratch = fakeInstance('scratch', {
      ephemeral: true,
      withDestroy: true,
      plan: async () => ({ steps: [] }),
    })
    ;(scratch._definition as { configSchema: unknown }).configSchema = z.object({
      region: z.string(),
    })

    const [only] = (await plan([scratch])).instances

    expect(only!.status).toBe('unknown')
    expect(only!.reason).toContain('region')
  })

  test('a difference outranks what every apply does', async () => {
    const rolls = fakeInstance('rolls', answering([{ ...CREATE, every: true }]))
    const makes = fakeInstance('makes', answering([CREATE]))

    expect((await plan([rolls])).result).toBe('every-apply')
    expect((await plan([rolls, makes])).result).toBe('change')
  })
})

describe("can't tell is never no change", () => {
  test('a module with no plan', async () => {
    const result = await plan([fakeInstance('old', { apply: mustNotRun.apply })])

    expect(result.result).toBe('unknown')
    expect(result.instances[0]).toEqual({
      name: 'old',
      module: 'mod-old',
      status: 'unknown',
      reason: 'module "mod-old" has no plan, so an apply would run it',
      steps: [],
    })
  })

  test('a definition made by an engine that does not bind plan', async () => {
    const instance = fakeInstance('old', answering([]))
    delete (instance._definition as { plan?: unknown }).plan

    expect((await plan([instance])).result).toBe('unknown')
  })

  test('a read that failed, and the rest is still planned', async () => {
    const broken = fakeInstance('broken', {
      plan: async () => {
        throw new Error('GET /zones answered 500')
      },
    })
    const fine = fakeInstance('fine', answering([CREATE]))

    const result = await plan([broken, fine])

    expect(result.instances[0]).toMatchObject({
      status: 'unknown',
      reason: 'GET /zones answered 500',
    })
    expect(result.instances[1]!.status).toBe('change')
    expect(result.result).toBe('unknown')
  })

  test('an unknown step', async () => {
    const half = fakeInstance('half', answering([CREATE, { action: 'unknown', what: 'routes' }]))

    expect((await plan([half])).instances[0]!.status).toBe('unknown')
  })

  test('an answer that is not a plan', async () => {
    const odd = fakeInstance('odd', { plan: async () => ({}) as never })

    expect((await plan([odd])).result).toBe('unknown')
  })

  test('a config apply would refuse', async () => {
    const instance = fakeInstance('strict', answering([]))
    ;(instance._definition as { configSchema: unknown }).configSchema = z.object({
      region: z.string(),
    })

    const [only] = (await plan([instance])).instances

    expect(only!.status).toBe('unknown')
    expect(only!.reason).toContain('region')
    expect(only!.applyFails).toBe(true)
  })
})

describe('the imports edge', () => {
  const reads = (name: string, from: ModuleInstance, output: string) =>
    fakeInstance(name, {
      imports: [from],
      plan: async (_config, ctx) => ({
        steps: [{ action: 'keep', what: ctx.output({ from: from.name, output }, 'field') }],
      }),
    })

  test('an output already true is handed on', async () => {
    const zone = fakeInstance('zone', answering([KEEP], { zoneId: 'z1' }))

    const result = await plan([zone, reads('site', zone, 'zoneId')])

    expect(result.instances[1]!.steps).toEqual([{ action: 'keep', what: 'z1' }])
  })

  test('one that exists only after an apply is said to be unknown', async () => {
    const zone = fakeInstance('zone', answering([CREATE]))

    const result = await plan([zone, reads('site', zone, 'zoneId')])

    expect(result.instances[1]).toMatchObject({
      status: 'unknown',
      reason: 'field needs "zoneId" of "zone", which exists only after an apply',
    })
  })

  test('the same for a module with no plan', async () => {
    const token = fakeInstance('token', {})

    const result = await plan([token, reads('site', token, 'tokenValue')])

    expect(result.instances[1]!.reason).toContain('exists only after an apply')
  })

  test('a credential a plan emitted is not handed on', async () => {
    const token = fakeInstance('token', {
      ...answering([KEEP], { tokenValue: 'tok_1234567890' }),
      secretOutputs: { tokenValue: { rotates: 'never' } },
    })

    const result = await plan([token, reads('site', token, 'tokenValue')])

    expect(JSON.stringify(result)).not.toContain('tok_1234567890')
    expect(result.instances[1]!.reason).toContain('exists only after an apply')
  })

  test('a reference apply would refuse is reported as apply words it', async () => {
    const other = fakeInstance('other', answering([KEEP]))
    const site = fakeInstance('site', {
      plan: async (_c, ctx) => ({
        steps: [{ action: 'keep', what: ctx.output({ from: 'other', output: 'id' }, 'field') }],
      }),
    })

    const result = await plan([other, site])

    expect(result.instances[1]!.reason).toContain("is not in this instance's imports")
  })
})

describe('nothing is written', () => {
  const sent: string[] = []
  const stubFetch = () => {
    sent.length = 0
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      sent.push(`${init?.method ?? 'GET'} ${input}`)
      return new Response('{}')
    }) as typeof fetch
  }

  test('a write never leaves, even when the module swallows the refusal', async () => {
    stubFetch()
    const careless = fakeInstance('careless', {
      plan: async () => {
        await fetch('https://api.example.com/x', { method: 'DELETE' }).catch(() => {})
        return { steps: [] }
      },
    })

    const [only] = (await plan([careless])).instances

    expect(sent).toEqual([])
    expect(only!.status).toBe('unknown')
    expect(only!.reason).toBe(
      'its plan tried to write (DELETE https://api.example.com/x), which was refused',
    )
  })

  test('there is nowhere to store a secret', async () => {
    const storing = fakeInstance('storing', {
      plan: async (_config, ctx) => {
        await ctx.storeSecret('KEY', 'value')
        return { steps: [] }
      },
    })

    expect((await plan([storing])).result).toBe('unknown')
  })

  test('the secrets a module is given cannot be changed', async () => {
    const secrets = { KEY: 'value-1' }
    const writing = fakeInstance('writing', {
      plan: async (_config, ctx) => {
        ;(ctx.secrets as Record<string, string>).OTHER = 'x'
        return { steps: [] }
      },
    })

    expect((await plan([writing], { secrets })).result).toBe('unknown')
    expect(secrets).toEqual({ KEY: 'value-1' })
  })

  test('the hold is released afterwards', async () => {
    stubFetch()
    await plan([fakeInstance('a', answering([]))])
    await fetch('https://api.example.com/x', { method: 'POST' })
    expect(sent).toEqual(['POST https://api.example.com/x'])
  })
})

describe('no secret is shown', () => {
  test('not in a step, a reason or anything a module prints', async () => {
    const value = 'shhh-4f9c2a81'
    const other = 'also-hidden-77'
    let printed = ''
    process.stderr.write = ((chunk: string) => {
      printed += chunk
      return true
    }) as typeof process.stderr.write
    const leaky = fakeInstance('leaky', {
      plan: async (_config, ctx) => {
        console.log('read with', ctx.secret('KEY'))
        process.stdout.write(`raw ${ctx.secret('KEY')}\n`)
        return {
          steps: [{ action: 'change', what: `var ${ctx.secret('KEY')}`, from: value, to: other }],
        }
      },
    })
    const failing = fakeInstance('failing', {
      plan: async () => {
        throw new Error(`refused ${value} and ${process.env.PLAN_TEST_API_TOKEN}`)
      },
    })

    process.env.PLAN_TEST_API_TOKEN = 'env-token-91ab'
    try {
      const result = await plan([leaky, failing], {
        secrets: { KEY: value, NESTED: { deeper: other } },
      })
      const everything = JSON.stringify(result) + printed
      expect(everything).not.toContain(value)
      expect(everything).not.toContain(other)
      expect(everything).not.toContain('env-token-91ab')
      expect(printed).toBe('read with [redacted]\nraw [redacted]\n')
    } finally {
      delete process.env.PLAN_TEST_API_TOKEN
    }
  })
})
