import { runSync, type SyncOptions } from '../src/sync'
import { ACCOUNT, fakeClock, type fakeSpace, type fakeTelegram } from './fakes'

export interface Run {
  stop: () => Promise<void>
  done: Promise<void>
  log: string[]
}

export function start(
  tg: ReturnType<typeof fakeTelegram>,
  space: ReturnType<typeof fakeSpace>,
  over: Partial<SyncOptions> = {},
): Run {
  const abort = new AbortController()
  const log: string[] = []
  const done = runSync({
    tg: tg.tg,
    state: tg.tg.state,
    space: space.space,
    account: ACCOUNT,
    clock: fakeClock(),
    log: (l) => log.push(l),
    signal: abort.signal,
    ...over,
  })
  // A run that fails is observed by the test through `done`; keep a late failure from being unhandled.
  done.catch(() => {})
  return {
    log,
    done,
    stop: async () => {
      abort.abort()
      await done
    },
  }
}

