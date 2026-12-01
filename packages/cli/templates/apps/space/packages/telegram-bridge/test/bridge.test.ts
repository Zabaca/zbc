import { describe, expect, test } from 'bun:test'
import { EXIT, exitCodeFor, runBridge, type Clock } from '../src/bridge'
import { LoginEndedError, type Position, type TelegramPort } from '../src/port'

const POS: Position = { pts: 10, qts: 0, date: 1_700_000_000, seq: 1 }

/** A clock that advances only when the loop sleeps, so a test runs in no time. */
function fakeClock(): Clock & { t: number } {
  const c = {
    t: 0,
    now: () => c.t,
    sleep: async (ms: number) => {
      c.t += ms
    },
    // A request that is still pending when the next macrotask runs is one Telegram never answered.
    timeout: async <T>(work: Promise<T>, ms: number, what: string): Promise<T> => {
      const hung = Symbol('hung')
      const first = await Promise.race([work, new Promise<typeof hung>((resolve) => setTimeout(() => resolve(hung), 0))])
      if (first === hung) {
        c.t += ms
        throw new Error(`${what} got no answer within ${Math.round(ms / 1000)}s`)
      }
      return first as T
    },
  }
  return c
}

const NEVER = new Promise<never>(() => {})

interface FakeOptions {
  /** Called for each `state()` request, from 1 (startup is 1, the first ping 2); throw to fail it, return NEVER to hang it. */
  onState?: (n: number) => Position | Promise<Position>
  /** Called after each `state()` request, so a test can deliver an update at a moment. */
  afterState?: (n: number, deliver: (kind: string) => void) => void
  connect?: () => Promise<void>
}

function fakeTelegram(o: FakeOptions = {}) {
  const calls: string[] = []
  let listener: (kind: string) => void = () => {}
  let requests = 0
  const tg: TelegramPort = {
    connect: async () => {
      calls.push('connect')
      await o.connect?.()
    },
    me: async () => ({ id: '4242' }),
    reportOffline: async () => void calls.push('offline'),
    state: async () => {
      requests++
      calls.push('state')
      try {
        return await (o.onState?.(requests) ?? POS)
      } finally {
        o.afterState?.(requests, (k) => listener(k))
      }
    },
    difference: async () => ({ kind: 'empty', newMessages: 0, otherUpdates: 0, kinds: {}, channels: [] }),
    channelDifference: async () => ({ kind: 'empty', newMessages: 0, otherUpdates: 0 }),
    onUpdate: (l) => {
      listener = l
    },
    disconnect: async () => void calls.push('disconnect'),
  }
  return { tg, calls }
}

const base = (clock: Clock, tg: TelegramPort, log: string[], extra: Partial<Parameters<typeof runBridge>[0]> = {}) => ({
  tg,
  clock,
  log: (l: string) => log.push(l),
  pingMs: 60_000,
  requestTimeoutMs: 30_000,
  silenceMs: 300_000,
  offlineEveryMs: 300_000,
  signal: new AbortController().signal,
  ...extra,
})

describe('runBridge', () => {
  test('connects, proves the login by asking Telegram, reports offline, and says so without naming anyone', async () => {
    const stop = new AbortController()
    const { tg, calls } = fakeTelegram({ afterState: (n) => n === 3 && stop.abort() })
    const log: string[] = []
    const out = await runBridge(base(fakeClock(), tg, log, { signal: stop.signal }))
    expect(out).toEqual({ kind: 'stopped' })
    expect(calls.slice(0, 3)).toEqual(['connect', 'state', 'offline'])
    expect(calls.at(-1)).toBe('disconnect')
    expect(log[0]).toContain('connected as Telegram user 4242')
    expect(log[0]).toContain('reported offline')
  })

  test('with a sync given it runs beside the loop, is told whose account it is, and ends the bridge when it fails', async () => {
    const accounts: string[] = []
    const log: string[] = []
    const { tg } = fakeTelegram()
    const boom = await runBridge(
      base(fakeClock(), tg, log, {
        sync: async (ctx) => {
          accounts.push(ctx.account)
          throw new Error('the space refused push (422)')
        },
      }),
    ).then(
      () => undefined,
      (e: unknown) => e,
    )
    expect(accounts).toEqual(['4242'])
    expect(log[0]).toContain('syncing to the space')
    expect((boom as Error).message).toContain('the space refused push')
    expect(exitCodeFor({ error: boom })).toBe(EXIT.failed)
  })

  test('a login Telegram ended while the sync was reading is signed out, not a failure to restart', async () => {
    const { tg, calls } = fakeTelegram()
    const out = await runBridge(
      base(fakeClock(), tg, [], {
        sync: async () => {
          throw new LoginEndedError('AUTH_KEY_DUPLICATED')
        },
      }),
    )
    expect(out).toEqual({ kind: 'signed-out', reason: 'AUTH_KEY_DUPLICATED' })
    expect(calls.at(-1)).toBe('disconnect')
  })

  test('the sync ending because the process was told to stop is a stop', async () => {
    const stop = new AbortController()
    const { tg } = fakeTelegram()
    const out = await runBridge(
      base(fakeClock(), tg, [], {
        signal: stop.signal,
        sync: async () => {
          stop.abort()
        },
      }),
    )
    expect(out).toEqual({ kind: 'stopped' })
  })

  test('a disconnect that never finishes does not keep the bridge alive: the failure that ended it (a send nobody answered) still comes out, and the process can exit at once', async () => {
    const { tg } = fakeTelegram()
    tg.disconnect = () => NEVER
    const log: string[] = []
    const error = await runBridge(
      base(fakeClock(), tg, log, {
        sync: async () => {
          throw new Error('a send was not answered')
        },
      }),
    ).then(
      () => undefined,
      (e: unknown) => e,
    )
    expect((error as Error).message).toBe('a send was not answered')
    expect(exitCodeFor({ error })).toBe(EXIT.failed)
    expect(log.some((l) => l.includes('disconnect did not finish'))).toBe(true)
  })

  test('without a door the bridge only connects, and says so', async () => {
    const stop = new AbortController()
    const { tg } = fakeTelegram({ afterState: (n) => n === 3 && stop.abort() })
    const log: string[] = []
    await runBridge(base(fakeClock(), tg, log, { signal: stop.signal }))
    expect(log[0]).toContain('no door configured, pushing nothing')
  })

  test('a login Telegram says is gone is signed out, at startup, and the connection is closed', async () => {
    const { tg, calls } = fakeTelegram({
      onState: () => {
        throw new LoginEndedError('AUTH_KEY_UNREGISTERED')
      },
    })
    const out = await runBridge(base(fakeClock(), tg, []))
    expect(out).toEqual({ kind: 'signed-out', reason: 'AUTH_KEY_UNREGISTERED' })
    expect(calls).toEqual(['connect', 'state', 'disconnect'])
  })

  test('a transient error at startup is NOT signed out: it throws, and the process exits 1 so the unit restarts', async () => {
    for (const failing of ['connect', 'state'] as const) {
      const { tg, calls } = fakeTelegram(
        failing === 'connect'
          ? { connect: async () => Promise.reject(new Error('network unreachable')) }
          : {
              onState: () => {
                throw new Error('Connection closed while receiving data')
              },
            },
      )
      const error = await runBridge(base(fakeClock(), tg, [])).then(
        () => undefined,
        (e: unknown) => e,
      )
      expect(error).toBeInstanceOf(Error)
      expect(error).not.toBeInstanceOf(LoginEndedError)
      expect(exitCodeFor({ error })).toBe(EXIT.failed)
      expect(calls.at(-1)).toBe('disconnect')
    }
  })

  test('a startup request Telegram never answers is a failure too, not a hang', async () => {
    const { tg } = fakeTelegram({ onState: () => NEVER })
    const error = await runBridge(base(fakeClock(), tg, [])).then(
      () => undefined,
      (e: unknown) => e,
    )
    expect((error as Error).message).toContain('state got no answer')
    expect(exitCodeFor({ error })).toBe(1)
  })

  test('exit codes: only a signed-out login is 78 (never restarted)', () => {
    expect(exitCodeFor({ outcome: { kind: 'signed-out', reason: 'x' } })).toBe(78)
    expect(exitCodeFor({ outcome: { kind: 'silent', quietForMs: 1 } })).toBe(1)
    expect(exitCodeFor({ outcome: { kind: 'stopped' } })).toBe(0)
    expect(exitCodeFor({ error: new LoginEndedError('SESSION_REVOKED') })).toBe(78)
    expect(exitCodeFor({ error: new Error('timeout') })).toBe(1)
  })

  test('a login ended mid-run (revoked in Devices) is signed out, not a restart loop', async () => {
    const { tg } = fakeTelegram({
      onState: (n) => {
        if (n === 4) throw new LoginEndedError('SESSION_REVOKED')
        return POS
      },
    })
    const out = await runBridge(base(fakeClock(), tg, []))
    expect(out).toEqual({ kind: 'signed-out', reason: 'SESSION_REVOKED' })
  })

  test('silence is a restart: pings that fail for longer than the limit end the run as silent, and no "alive: 0" is logged on the way', async () => {
    const { tg, calls } = fakeTelegram({
      onState: (n) => {
        if (n >= 3) throw new Error('timeout')
        return POS
      },
    })
    const log: string[] = []
    const clock = fakeClock()
    const out = await runBridge(base(clock, tg, log))
    expect(out.kind).toBe('silent')
    // Last heard at the first answered ping (60s); gives up past the 300s limit.
    expect(clock.t).toBe(420_000)
    expect(calls.at(-1)).toBe('disconnect')
    expect(log.filter((l) => l.startsWith('ping failed'))).toHaveLength(6)
    expect(log.filter((l) => l.startsWith('alive'))).toEqual([])
  })

  test('a ping Telegram never answers still restarts: the silence check does not wait on the hung request', async () => {
    const { tg } = fakeTelegram({ onState: (n) => (n >= 3 ? NEVER : POS) })
    const log: string[] = []
    const clock = fakeClock()
    const out = await runBridge(base(clock, tg, log))
    expect(out.kind).toBe('silent')
    // Each round: a 60s sleep, then a ping that gives up after 30s.
    expect(log.some((l) => l.includes('ping got no answer within 30s'))).toBe(true)
    expect(clock.t).toBeLessThan(900_000)
  })

  test('an update from Telegram counts as hearing from it, so a bridge with a failing ping but live updates keeps running', async () => {
    const stop = new AbortController()
    const { tg } = fakeTelegram({
      onState: (n) => {
        if (n >= 3) throw new Error('timeout')
        return POS
      },
      afterState: (n, deliver) => {
        deliver('UpdateNewMessage')
        if (n === 13) stop.abort()
      },
    })
    const out = await runBridge(base(fakeClock(), tg, [], { signal: stop.signal }))
    expect(out).toEqual({ kind: 'stopped' })
  })

  test('the offline status is repeated, and a log line carries kinds and counts only', async () => {
    const stop = new AbortController()
    const { tg, calls } = fakeTelegram({
      afterState: (n, deliver) => {
        if (n === 4) deliver('UpdateNewMessage')
        if (n === 11) stop.abort()
      },
    })
    const log: string[] = []
    await runBridge(base(fakeClock(), tg, log, { signal: stop.signal }))
    // At start, then every 5 minutes of the fake clock (10 pings = 600s).
    expect(calls.filter((c) => c === 'offline').length).toBeGreaterThanOrEqual(3)
    const alive = log.find((l) => l.startsWith('alive'))
    expect(alive).toContain('UpdateNewMessage=1')
  })
})
