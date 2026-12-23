import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { defineModule } from '../../templates/infra/src/define-module'
import { applyInstances } from './apply'
import { destroyInstances } from './destroy'
import { fakeInstance } from './fixtures'

const opts = { secrets: {} as Record<string, string>, projectRoot: '/project' }

describe('destroyInstances', () => {
  test('tears down in reverse dependency order', async () => {
    const torn: string[] = []
    const track = (name: string) => async () => {
      torn.push(name)
    }
    const db = fakeInstance('main-db', { destroy: track('main-db') })
    const web = fakeInstance('web', { imports: [db], destroy: track('web') })

    await destroyInstances([db, web], opts)
    expect(torn).toEqual(['web', 'main-db'])
  })

  test('an instance with no destroy is skipped, not an error', async () => {
    const torn: string[] = []
    const a = fakeInstance('a')
    const b = fakeInstance('b', {
      destroy: async () => {
        torn.push('b')
      },
    })
    await destroyInstances([a, b], opts)
    expect(torn).toEqual(['b'])
  })

  test('a target tears down ONLY that instance — a dependency is shared infra', async () => {
    const torn: string[] = []
    const track = (name: string) => async () => {
      torn.push(name)
    }
    const db = fakeInstance('main-db', { destroy: track('main-db') })
    const web = fakeInstance('web', { imports: [db], destroy: track('web') })

    await destroyInstances([db, web], { ...opts, target: 'web' })
    expect(torn).toEqual(['web'])
  })

  test('an unknown target names what was available', async () => {
    await expect(
      destroyInstances([fakeInstance('a', { withDestroy: true })], { ...opts, target: 'ghost' }),
    ).rejects.toThrow(/Instance "ghost" not found\. Available: a/)
  })
})

describe('a destroy that reads an import', () => {
  test('the engine applies that instance on demand, once', async () => {
    // The case this replaced: `cloudflare`'s destroy needs the API token minted
    // by an imported `cloudflare-token`, the engine passed `imports: {}`, and
    // the module carried a swallowed catch plus a secrets.yaml fallback.
    let applies = 0
    const token = fakeInstance('deploy-token', {
      apply: async () => {
        applies += 1
        return { tokenValue: 'minted' }
      },
      withDestroy: true,
    })
    const seen: string[] = []
    const web = fakeInstance('web', {
      imports: [token],
      destroy: async (_config, ctx) => {
        seen.push(ctx.output({ from: 'deploy-token', output: 'tokenValue' }, 'apiToken'))
        seen.push(ctx.output({ from: 'deploy-token', output: 'tokenValue' }, 'apiToken'))
      },
    })

    await destroyInstances([token, web], opts)

    expect(seen).toEqual(['minted', 'minted'])
    expect(applies).toBe(1)
  })

  test('the on-demand apply is shared across the run', async () => {
    let applies = 0
    const token = fakeInstance('deploy-token', {
      apply: async () => {
        applies += 1
        return { tokenValue: 'minted' }
      },
    })
    const read = (name: string) =>
      fakeInstance(name, {
        imports: [token],
        destroy: async (_config, ctx) => {
          ctx.output({ from: 'deploy-token', output: 'tokenValue' }, 'apiToken')
        },
      })

    await destroyInstances([token, read('web'), read('api')], opts)
    expect(applies).toBe(1)
  })

  test("the import's own imports are applied first", async () => {
    const order: string[] = []
    const zone = fakeInstance('zone', {
      apply: async () => {
        order.push('zone')
        return { zoneId: 'z1' }
      },
    })
    const token = fakeInstance('deploy-token', {
      imports: [zone],
      apply: async (_config, ctx) => {
        order.push('deploy-token')
        return { tokenValue: `minted-${ctx.output({ from: 'zone', output: 'zoneId' }, 'zone')}` }
      },
    })
    let seen: string | undefined
    const web = fakeInstance('web', {
      imports: [token],
      destroy: async (_config, ctx) => {
        seen = ctx.output({ from: 'deploy-token', output: 'tokenValue' }, 'apiToken')
      },
    })

    await destroyInstances([zone, token, web], opts)

    expect(order).toEqual(['zone', 'deploy-token'])
    expect(seen).toBe('minted-z1')
  })

  test('the destroy body re-runs after an import is applied — so resolve before you delete', async () => {
    // How a synchronous `ctx.output` can trigger an asynchronous apply: the
    // context signals, the engine applies, the destroy runs again from the top.
    // Every core destroy reads its credential on its first line, which is what
    // makes this safe — a destroy that deleted something and THEN asked for an
    // import would delete it twice. Two imports, two signals, three passes.
    let passes = 0
    const a = fakeInstance('a', { apply: async () => ({ v: 'a' }) })
    const b = fakeInstance('b', { apply: async () => ({ v: 'b' }) })
    const web = fakeInstance('web', {
      imports: [a, b],
      destroy: async (_config, ctx) => {
        passes += 1
        ctx.output({ from: 'a', output: 'v' }, 'first')
        ctx.output({ from: 'b', output: 'v' }, 'second')
      },
    })

    await destroyInstances([a, b, web], opts)
    expect(passes).toBe(3)
  })

  test('a destroy that never asks applies nothing — opt-by-use', async () => {
    let applied = false
    const token = fakeInstance('deploy-token', {
      apply: async () => {
        applied = true
        return { tokenValue: 'minted' }
      },
      withDestroy: true,
    })
    const web = fakeInstance('web', { imports: [token], withDestroy: true })

    await destroyInstances([token, web], opts)
    expect(applied).toBe(false)
  })

  test('a TARGETED destroy that needs an import says it cannot be done, and proposes nothing that fails', async () => {
    // It must not apply a resource nothing later in the run would tear down, and
    // outputs are not kept, so no earlier apply stands in for it either.
    let applies = 0
    const token = fakeInstance('deploy-token', {
      apply: async () => {
        applies++
        return { tokenValue: 'minted' }
      },
      withDestroy: true,
    })
    const web = fakeInstance('web', {
      imports: [token],
      destroy: async (_config, ctx) => {
        ctx.output({ from: 'deploy-token', output: 'tokenValue' }, 'apiToken')
      },
    })

    const first = await run([token, web], { target: 'web' })
    expect(applies).toBe(0)

    // What a reader could take from it, done: apply the import, then repeat.
    await applyInstances([token], opts)
    const second = await run([token, web], { target: 'web' })
    expect(second.error?.message).toBe(first.error!.message)

    const said = first.error!.message
    expect(said).toContain('"web" cannot be destroyed by name')
    expect(said).toContain('outputs are not kept between runs')
    expect(said).toContain('Delete it in the provider by hand, and remove its instance file.')
    expect(said).toContain('every instance there that can be destroyed')
    // So none of it proposes that, nor a run of anything.
    expect(said).not.toMatch(/`zbc|zbc apply|first|again/)
  })

  test('an import whose credential never rotates offers no whole environment destroy', async () => {
    const held = fakeInstance('service-token', {
      withDestroy: true,
      secretOutputs: { clientSecret: { rotates: 'never' } },
      apply: async () => ({ clientSecret: 'held' }),
    })
    const web = fakeInstance('web', {
      imports: [held],
      destroy: async (_config, ctx) => {
        ctx.output({ from: 'service-token', output: 'clientSecret' }, 'apiToken')
      },
    })

    for (const over of [{ target: 'web' }, {}]) {
      const { error } = await run([held, web], over)

      expect(error?.message).toContain(
        'Delete it in the provider by hand, and remove its instance file.',
      )
      expect(error?.message).not.toMatch(/whole environment|deliberately|run it again/)
      expect(error?.message).not.toMatch(/zbc apply|`zbc/)
    }

    // The whole environment run is the one that says why it will not apply it.
    const { error } = await run([held, web])
    expect(error?.message).toContain('that could rotate a value held outside this run')
  })

  test('an import that is not among the instances being destroyed refuses the same', async () => {
    const outside = fakeInstance('deploy-token', {
      apply: async () => ({ tokenValue: 'minted' }),
    })
    const web = fakeInstance('web', {
      imports: [outside],
      destroy: async (_config, ctx) => {
        ctx.output({ from: 'deploy-token', output: 'tokenValue' }, 'apiToken')
      },
    })

    const { error } = await run([web], { target: 'web' })

    expect(error?.message).toContain('"web" cannot be destroyed by name')
    expect(error?.message).toContain('Delete it in the provider by hand')
    expect(error?.message).toContain('Only a destroy of the whole environment applies')
  })

  test('nor is a whole environment destroy offered when that import holds a credential', async () => {
    const held = fakeInstance('service-token', {
      secretOutputs: { clientSecret: { rotates: 'never' } },
      apply: async () => ({ clientSecret: 'held' }),
    })
    const outside = fakeInstance('deploy-token', {
      imports: [held],
      apply: async () => ({ tokenValue: 'minted' }),
    })
    const web = fakeInstance('web', {
      imports: [outside],
      destroy: async (_config, ctx) => {
        ctx.output({ from: 'deploy-token', output: 'tokenValue' }, 'apiToken')
      },
    })

    const { error } = await run([web], { target: 'web' })

    expect(error?.message).toContain('"web" cannot be destroyed by name')
    expect(error?.message).not.toContain('whole environment')
  })

  test('with something a second run can fix beside it, only that is to be run again', async () => {
    const held = fakeInstance('service-token', {
      secretOutputs: { clientSecret: { rotates: 'never' } },
      apply: async () => ({ clientSecret: 'held' }),
    })
    const web = fakeInstance('web', {
      imports: [held],
      destroy: async (_config, ctx) => {
        ctx.output({ from: 'service-token', output: 'clientSecret' }, 'apiToken')
      },
    })
    const files = fakeInstance('files', { destroy: refuses('HTTP 500') })

    const { error } = await run([held, web, files])

    expect(error?.message).toContain(
      'Fix what failed and run it again; that does not change what is to be deleted by hand.',
    )
  })

  test('a half-written ref is reported as the typo it is, before anything is applied', async () => {
    let applied = false
    const token = fakeInstance('deploy-token', {
      apply: async () => {
        applied = true
        return { tokenValue: 'minted' }
      },
    })
    const web = fakeInstance('web', {
      imports: [token],
      // `output` missing — a typo in the instance file. Provisioning a token
      // and THEN reporting the typo is the wrong order to fail in.
      destroy: async (_config, ctx) => {
        ctx.output({ from: 'deploy-token' }, 'apiToken')
      },
    })

    await expect(destroyInstances([token, web], opts)).rejects.toThrow(
      /apiToken must name both an instance/,
    )
    expect(applied).toBe(false)
  })

  test("a destroy that swallows the engine's signal is called out, not left silent", async () => {
    // Exactly the shape the old `cloudflare` destroy had — try the reference,
    // catch, fall back — so it is the shape a consumer's fork is carrying.
    // Nothing survives a bare catch, so the engine notices afterwards.
    const lines: string[] = []
    const log = console.log
    console.log = (...args: unknown[]) => void lines.push(args.join(' '))
    try {
      const token = fakeInstance('deploy-token', { apply: async () => ({ tokenValue: 'minted' }) })
      let used = ''
      const web = fakeInstance('web', {
        imports: [token],
        destroy: async (_config, ctx) => {
          try {
            used = ctx.output({ from: 'deploy-token', output: 'tokenValue' }, 'apiToken')
          } catch {
            used = 'fallback'
          }
        },
      })
      await destroyInstances([token, web], opts)
      expect(used).toBe('fallback')
      expect(lines.join('\n')).toMatch(/swallowed the error/)
    } finally {
      console.log = log
    }
  })

  test('every instance applied on demand is confirmed, transitive ones included', async () => {
    // A `→ applying X` with no `✓` under it reads like the apply hung, and the
    // line is also a claim — "this destroy created it" — that must not be
    // printed for an instance an earlier body already pulled in.
    const lines: string[] = []
    const log = console.log
    console.log = (...args: unknown[]) => void lines.push(args.join(' '))
    try {
      const root = fakeInstance('root-cred', { withDestroy: true, apply: async () => ({ v: 'r' }) })
      const token = fakeInstance('deploy-token', {
        imports: [root],
        withDestroy: true,
        apply: async () => ({ tokenValue: 'minted' }),
      })
      const web = fakeInstance('web', {
        imports: [token],
        destroy: async (_config, ctx) => {
          ctx.output({ from: 'deploy-token', output: 'tokenValue' }, 'apiToken')
        },
      })

      await destroyInstances([root, token, web], opts)

      const applied = lines.filter((line) => line.includes("web's destroy needs it"))
      expect(applied).toEqual([
        "✓ root-cred applied, because web's destroy needs it; destroyed below unless something left standing imports it",
        "✓ deploy-token applied, because web's destroy needs it; destroyed below unless something left standing imports it",
      ])
    } finally {
      console.log = log
    }
  })

  test('a reference to an instance that is not imported still fails by name', async () => {
    const web = fakeInstance('web', {
      destroy: async (_config, ctx) => {
        ctx.output({ from: 'ghost', output: 'v' }, 'apiToken')
      },
    })
    await expect(destroyInstances([web], opts)).rejects.toThrow(
      /apiToken references instance "ghost", which is not in this instance's imports/,
    )
  })

  test('an output the applied instance does not emit fails by name, without looping', async () => {
    const token = fakeInstance('deploy-token', { apply: async () => ({ tokenValue: 'minted' }) })
    const web = fakeInstance('web', {
      imports: [token],
      destroy: async (_config, ctx) => {
        ctx.output({ from: 'deploy-token', output: 'nope' }, 'apiToken')
      },
    })
    await expect(destroyInstances([token, web], opts)).rejects.toThrow(
      /references output "nope" on instance "deploy-token", which doesn't emit it/,
    )
  })

  test('ctx.secret works in a destroy exactly as it does in an apply', async () => {
    let seen: string | undefined
    const inst = fakeInstance('one', {
      destroy: async (_config, ctx) => {
        seen = ctx.secret('FLY_API_TOKEN')
      },
    })
    await destroyInstances([inst], { ...opts, secrets: { FLY_API_TOKEN: 'tok' } })
    expect(seen).toBe('tok')
  })
})

// ── readiness on the destroy path ───────────────────────────────────────────
//
// A destroy that reads an import gets that instance applied on demand, which
// makes the handover the same edge the apply path gates — and the same
// just-minted credential, with the same window where it authenticates and
// cannot act.

describe('readiness on the on-demand apply', () => {
  test("the destroy waits for the probe before it sees the import's output", async () => {
    const ran: string[] = []
    let attempts = 0
    const token = fakeInstance('deploy-token', {
      apply: async () => {
        ran.push('apply:deploy-token')
        return { tokenValue: 'minted' }
      },
      ready: {
        proves: 'the minted token can act',
        intervalMs: 1,
        timeoutMs: 1_000,
        probe: async () => {
          attempts += 1
          ran.push(`probe:${attempts}`)
          if (attempts < 3) throw new Error('10000: Authentication error')
        },
      },
    })
    const web = fakeInstance('web', {
      imports: [token],
      destroy: async (_config, ctx) => {
        ran.push(
          `destroy:${ctx.output({ from: 'deploy-token', output: 'tokenValue' }, 'apiToken')}`,
        )
      },
    })

    await destroyInstances([token, web], opts)

    expect(ran).toEqual(['apply:deploy-token', 'probe:1', 'probe:2', 'probe:3', 'destroy:minted'])
  })
})

/**
 * `retain: true`: a resource `zbc destroy` must never delete (a database of
 * records, the bucket of their files), on an instance whose module has a
 * deleting `destroy` for every other instance of it.
 */
const tracked = () => {
  const torn: string[] = []
  const track = (name: string) => async () => {
    torn.push(name)
  }
  return { torn, track }
}

describe('a retained instance', () => {
  test('a whole-environment destroy tears down the rest and leaves it standing', async () => {
    const { torn, track } = tracked()
    const records = fakeInstance('records-db', { destroy: track('records-db'), retain: true })
    const files = fakeInstance('records-files', { destroy: track('records-files'), retain: true })
    const web = fakeInstance('web', { imports: [records, files], destroy: track('web') })

    await destroyInstances([records, files, web], opts)
    expect(torn).toEqual(['web'])
  })

  test('naming it as the target is refused, not skipped, and nothing is destroyed', async () => {
    const { torn, track } = tracked()
    const records = fakeInstance('records-db', { destroy: track('records-db'), retain: true })

    await expect(destroyInstances([records], { ...opts, target: 'records-db' })).rejects.toThrow(
      /records-db.*retain/,
    )
    expect(torn).toEqual([])
  })

  test('the module’s destroy is not reachable from the instance at all', () => {
    // So an engine that knows nothing of `retain` (a CLI older than the
    // vendored engine) still has nothing to call, and skips it as it skips any
    // module without a destroy.
    const records = fakeInstance('records-db', { withDestroy: true, retain: true })
    expect(records._definition.destroy).toBeUndefined()
    expect(records.retain).toBe(true)
    // …while another instance of the same module keeps it.
    expect(fakeInstance('scratch-db', { withDestroy: true })._definition.destroy).toBeDefined()
  })

  test('a destroy that reads its output applies it on demand and leaves it standing, and says so', async () => {
    // Refusing would make the importer's destroy impossible: a destroy run starts
    // with no outputs, so the only way to read one is to apply the instance. Its
    // apply is the ordinary idempotent one, which adopts the existing resource.
    const { torn, track } = tracked()
    let applies = 0
    const records = fakeInstance('records-db', {
      apply: async () => {
        applies += 1
        return { databaseId: 'db-live' }
      },
      destroy: track('records-db'),
      retain: true,
    })
    const seen: string[] = []
    const web = fakeInstance('web', {
      imports: [records],
      destroy: async (_config, ctx) => {
        seen.push(ctx.output({ from: 'records-db', output: 'databaseId' }, 'database'))
        torn.push('web')
      },
    })
    const lines: string[] = []
    const realLog = console.log
    console.log = (...args: unknown[]) => {
      lines.push(args.join(' '))
    }
    try {
      await destroyInstances([records, web], opts)
    } finally {
      console.log = realLog
    }

    expect(seen).toEqual(['db-live'])
    expect(applies).toBe(1)
    expect(torn).toEqual(['web'])
    const log = lines.join('\n')
    expect(log).toMatch(/records-db applied.*retained.*leaves it standing/)
    expect(log).not.toMatch(/records-db applied.*tears it down/)
  })

  test('retain and ephemeral together are refused when the instance is declared', () => {
    // Ephemeral destroys on every apply; a retained resource is one nothing may destroy.
    expect(() =>
      fakeInstance('records-db', { withDestroy: true, retain: true, ephemeral: true }),
    ).toThrow(/records-db.*retain.*ephemeral/)
  })
})

// ── a destroy that failed ───────────────────────────────────────────────────
//
// Six built-ins logged a refused delete and returned, because a throw stopped
// the whole run; the engine then printed `destroyed` over a resource that was
// still there. The engine now carries on past a failure, so a module can say it
// failed (ADR-0028).

/** Run a destroy, keeping what it printed and what it threw. */
async function run(
  instances: Parameters<typeof destroyInstances>[0],
  over: Partial<Parameters<typeof destroyInstances>[1]> = {},
): Promise<{ log: string; error?: Error }> {
  const lines: string[] = []
  const realLog = console.log
  console.log = (...args: unknown[]) => void lines.push(args.join(' '))
  try {
    await destroyInstances(instances, { ...opts, ...over })
    return { log: lines.join('\n') }
  } catch (error) {
    return { log: lines.join('\n'), error: error as Error }
  } finally {
    console.log = realLog
  }
}

const refuses = (why: string) => async () => {
  throw new Error(why)
}

describe('a destroy that fails', () => {
  test('the instances that do not depend on it are still destroyed, and it is named at the end', async () => {
    const { torn, track } = tracked()
    const db = fakeInstance('db', { destroy: track('db') })
    const files = fakeInstance('files', { destroy: refuses('the bucket is not empty') })
    const web = fakeInstance('web', { destroy: track('web') })

    const { log, error } = await run([db, files, web])

    expect(torn.toSorted()).toEqual(['db', 'web'])
    expect(error?.message).toMatch(/1 instance\(s\) still stand/)
    expect(error?.message).toContain('mod-files:files: the bucket is not empty')
    expect(log).not.toContain('files destroyed')
    expect(log).toContain('✓ mod-db:db destroyed')
  })

  test('what a failed instance imports, directly or not, is left standing for it', async () => {
    const { torn, track } = tracked()
    const zone = fakeInstance('zone', { destroy: track('zone') })
    const bucket = fakeInstance('bucket', { imports: [zone], destroy: track('bucket') })
    const web = fakeInstance('web', { imports: [bucket], destroy: refuses('HTTP 500') })
    const other = fakeInstance('other', { destroy: track('other') })

    const { log, error } = await run([zone, bucket, web, other])

    expect(torn).toEqual(['other'])
    expect(error?.message).toMatch(/3 instance\(s\) still stand/)
    expect(error?.message).toContain('mod-bucket:bucket: not tried, because web still stands')
    expect(error?.message).toContain('mod-zone:zone: not tried, because bucket still stands')
    expect(log).not.toContain('bucket destroyed')
    expect(log).not.toContain('zone destroyed')
  })

  test('the hold passes through an instance that has no destroy, or is retained', async () => {
    const { torn, track } = tracked()
    const under = fakeInstance('under', { destroy: track('under') })
    const kept = fakeInstance('kept', {
      imports: [under],
      destroy: track('kept'),
      retain: true,
    })
    const plain = fakeInstance('plain', { imports: [kept] })
    const web = fakeInstance('web', { imports: [plain], destroy: refuses('HTTP 500') })

    const { error } = await run([under, kept, plain, web])

    expect(torn).toEqual([])
    expect(error?.message).toContain('mod-under:under: not tried, because kept still stands')
    // Neither would have been deleted anyway, so neither is listed as a failure.
    expect(error?.message).toMatch(/2 instance\(s\) still stand/)
  })

  test('a config its module refuses is one instance not destroyed, not the end of the run', async () => {
    const { torn, track } = tracked()
    const strict = defineModule({
      name: 'strict',
      configSchema: z.object({ name: z.string() }),
      outputs: z.object({}),
      apply: async () => ({}),
      destroy: track('strict'),
    }).instance({ name: 'bad', config: {} as { name: string } })
    const other = fakeInstance('other', { destroy: track('other') })

    const { error } = await run([other, strict])

    expect(torn).toEqual(['other'])
    expect(error?.message).toContain('strict:bad')
  })

  test('an ephemeral instance left standing fails a destroy, though it would not fail an apply', async () => {
    const files = fakeInstance('files', {
      ephemeral: true,
      destroy: async () => {
        throw Object.assign(new Error('the bucket is not empty'), {
          [Symbol.for('zbc.destroy.leftStanding')]: true,
        })
      },
    })
    const { log, error } = await run([files])
    expect(error?.message).toContain('mod-files:files: the bucket is not empty')
    expect(log).not.toContain('✓')
  })

  test('what this run applied for a destroy that then failed is named as live', async () => {
    const credential = (name: string, withDestroy: boolean) =>
      fakeInstance(name, {
        apply: async () => ({ tokenValue: 'minted' }),
        ...(withDestroy ? { destroy: async () => {} } : {}),
      })
    const token = credential('deploy-token', true)
    const fixed = credential('fixed-token', false)
    const web = fakeInstance('web', {
      imports: [token, fixed],
      destroy: async (_config, ctx) => {
        ctx.output({ from: 'deploy-token', output: 'tokenValue' }, 'apiToken')
        ctx.output({ from: 'fixed-token', output: 'tokenValue' }, 'apiToken')
        throw new Error('HTTP 500')
      },
    })

    const { error } = await run([token, fixed, web])

    expect(error?.message).toContain('3 instance(s) still stand')
    expect(error?.message).toContain(
      'mod-deploy-token:deploy-token: not tried, because web still stands and imports it; ' +
        "this run applied it for web's destroy, so it is live",
    )
    expect(error?.message).toContain(
      "mod-fixed-token:fixed-token: this run applied it for web's destroy, so it is live; it has no destroy",
    )
  })

  test('a targeted destroy that fails says so', async () => {
    const web = fakeInstance('web', { destroy: refuses('HTTP 500') })
    const { log, error } = await run([web], { target: 'web' })
    expect(error?.message).toContain('mod-web:web: HTTP 500')
    expect(log).toContain('web was NOT destroyed')
    expect(log).not.toContain('✓')
  })

  test('a credential minted during the run is scrubbed from the reason', async () => {
    const token = fakeInstance('deploy-token', {
      apply: async () => ({ tokenValue: 'minted-credential-value' }),
      secretOutputs: { tokenValue: { rotates: 'each-apply' } },
    })
    const web = fakeInstance('web', {
      imports: [token],
      destroy: async (_config, ctx) => {
        throw new Error(
          `refused Bearer ${ctx.output({ from: 'deploy-token', output: 'tokenValue' }, 'apiToken')}`,
        )
      },
    })

    const { log, error } = await run([token, web])

    expect(error?.message).toContain('[redacted: deploy-token.tokenValue]')
    expect(error?.message).not.toContain('minted-credential-value')
    expect(log).not.toContain('minted-credential-value')
  })
})
