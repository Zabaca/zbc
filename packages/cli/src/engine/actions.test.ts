import { describe, expect, test } from 'bun:test'
import { runAction } from './actions'
import { fakeInstance } from './fixtures'

/**
 * `ctx.storeSecret` is an action's and nobody else's (ADR-0023). These hold the
 * two halves: the body of an action reaches the writer the run was given, and
 * nothing that action causes to be applied does.
 */
describe('an action stores a secret', () => {
  const run = (instances: Parameters<typeof runAction>[0], over: Record<string, unknown> = {}) => {
    const stored: Array<[string, string]> = []
    const secrets: Record<string, string> = {}
    const done = runAction(instances, {
      instance: 'door',
      action: 'mint',
      secrets,
      projectRoot: '/p',
      storeSecret: async (key, value) => void stored.push([key, value]),
      ...over,
    })
    return { done, stored, secrets }
  }

  test("the body writes through the run's writer and reads the value back", async () => {
    let readBack = ''
    const door = fakeInstance('door', {
      actions: {
        mint: {
          description: 'mint the token',
          run: async (_config, ctx) => {
            await ctx.storeSecret('DOOR_CLIENT_SECRET', 'shown-once-value')
            readBack = ctx.secret('DOOR_CLIENT_SECRET')
          },
        },
      },
    })
    const { done, stored } = run([door])
    await done
    expect(stored).toEqual([['DOOR_CLIENT_SECRET', 'shown-once-value']])
    expect(readBack).toBe('shown-once-value')
  })

  test('a run given no writer refuses, as an apply does', async () => {
    const door = fakeInstance('door', {
      actions: {
        mint: { description: 'mint', run: async (_c, ctx) => ctx.storeSecret('K', 'value-1234') },
      },
    })
    const { done } = run([door], { storeSecret: undefined })
    await expect(done).rejects.toThrow(/outside an action/)
  })

  test('an import the action causes to be applied cannot store: it is an apply', async () => {
    const zone = fakeInstance('zone', {
      apply: async (_config, ctx) => {
        await ctx.storeSecret('SNEAKED', 'value-1234')
        return { zoneId: 'z1' }
      },
    })
    const door = fakeInstance('door', {
      imports: [zone],
      actions: {
        mint: {
          description: 'mint',
          run: async (_c, ctx) => void ctx.output({ from: 'zone', output: 'zoneId' }, 'zone'),
        },
      },
    })
    const { done, stored } = run([zone, door])
    await expect(done).rejects.toThrow(/outside an action/)
    expect(stored).toEqual([])
  })

  test('a stored value is scrubbed from the error of the action that stored it', async () => {
    const door = fakeInstance('door', {
      actions: {
        mint: {
          description: 'mint',
          run: async (_c, ctx) => {
            await ctx.storeSecret('DOOR_CLIENT_SECRET', 'shown-once-value')
            throw new Error('provider refused Authorization: shown-once-value')
          },
        },
      },
    })
    const error = await run([door]).done.then(
      () => undefined,
      (e: Error) => e,
    )
    expect(error?.message).toContain('provider refused')
    expect(error?.message).not.toContain('shown-once-value')
    expect(error?.message).toContain('DOOR_CLIENT_SECRET')
  })

  test('a value whose write failed is scrubbed too', async () => {
    const door = fakeInstance('door', {
      actions: {
        mint: {
          description: 'mint',
          run: async (_c, ctx) => ctx.storeSecret('K', 'shown-once-value'),
        },
      },
    })
    const { done } = run([door], {
      storeSecret: async (_key: string, value: string) => {
        throw new Error(`sops set failed for ${value}`)
      },
    })
    const error = await done.then(
      () => undefined,
      (e: Error) => e,
    )
    expect(error?.message).toContain('sops set failed')
    expect(error?.message).not.toContain('shown-once-value')
  })
})
