// The words the live object and the stores that tell it share: what a message may say, what a page is sent, and that telling can never fail or wait on the change that caused it.
import { describe, expect, test } from 'bun:test'
import { EVERYONE, isLiveMachine, LIVE_CLOSE_PROVE_AGAIN, LIVE_BRIDGES, LIVE_CLOSE_SIGNED_OUT, LIVE_MACHINES, LIVE_NAME, MACHINE_SOCKET_LIFE_MS, MACHINE_TOPICS_HEADER, MEET_TOPIC, nudgeMeetWatchers, openMachineSocket, type LiveMachine, type LiveMessage, isFor, liveFrame, machineFrame, nudgeLive, openPeople, ownersOf, parseLiveFrame, parseLiveMessage, sendLive, teamOf, tellLive } from '../src'
import { northfield } from './helpers'

/** A namespace that records the messages it is told and the names it was asked for. */
function recorder(opts: { tell?: (m: LiveMessage) => unknown; open?: () => unknown; nudge?: (m: LiveMachine) => unknown; meet?: () => unknown } = {}) {
  const told: LiveMessage[] = []
  const nudged: LiveMachine[] = []
  const meetNudges: number[] = []
  const names: string[] = []
  const ns = {
    idFromName: (name: string) => {
      names.push(name)
      return name
    },
    get: () => ({
      tell: (m: LiveMessage) => {
        told.push(m)
        return opts.tell?.(m)
      },
      openPeople: () => opts.open?.() ?? [],
      nudge: (m: LiveMachine) => {
        nudged.push(m)
        return opts.nudge?.(m)
      },
      nudgeMeetWatchers: () => {
        meetNudges.push(meetNudges.length + 1)
        return opts.meet?.()
      },
    }),
  }
  return { ns, told, names, nudged, meetNudges }
}

const settle = () => new Promise((r) => setTimeout(r, 0))

describe('a message', () => {
  test('names a part, the people it is for and perhaps one conversation; anything else is refused', () => {
    expect(parseLiveMessage({ part: 'chat', people: ['A@Northfield.example'], conversation: 'chat:channel:3' })).toEqual({ part: 'chat', people: ['a@northfield.example'], conversation: 'chat:channel:3' })
    expect(parseLiveMessage({ part: 'calls', people: EVERYONE })).toEqual({ part: 'calls', people: EVERYONE })
    for (const bad of [null, 'chat', {}, { part: 'weather', people: [] }, { part: 'mail', people: 'some' }, { part: 'mail', people: [7] }, { part: 'mail', people: [''] }, { part: 'mail', people: [], conversation: '' }, { part: 'mail', people: [], conversation: 4 }]) {
      expect([bad, parseLiveMessage(bad)]).toEqual([bad, null])
    }
    expect(parseLiveMessage({ part: 'mail', people: Array.from({ length: 201 }, (_, i) => `p${i}@x.example.com`) })).toBeNull()
  })

  test('is for the people it names, or for everyone', () => {
    expect(isFor({ part: 'mail', people: ['a@northfield.example'] }, ' A@northfield.example ')).toBe(true)
    expect(isFor({ part: 'mail', people: ['a@northfield.example'] }, 'b@northfield.example')).toBe(false)
    expect(isFor({ part: 'calls', people: EVERYONE }, 'anyone@northfield.example')).toBe(true)
  })

  test('reaches the page as the part and the conversation, and nothing of who it was for', () => {
    const frame = liveFrame({ part: 'chat', people: ['a@northfield.example'], conversation: 'chat:7' })
    expect(JSON.parse(frame)).toEqual({ t: 'changed', part: 'chat', conversation: 'chat:7' })
    expect(frame).not.toContain('northfield.example')
    expect(parseLiveFrame(frame)).toEqual({ part: 'chat', conversation: 'chat:7' })
    expect(parseLiveFrame(liveFrame({ part: 'mail', people: EVERYONE }))).toEqual({ part: 'mail' })
  })

  test('a page reads a frame as a frame only when it is one it knows', () => {
    for (const other of ['pong', 'not json', '{"t":"changed","part":"weather"}', '{"t":"hello"}', '{"t":"changed","part":"mail","conversation":""}', 'null', '7']) expect([other, parseLiveFrame(other)]).toEqual([other, null])
  })
})

describe('sending, which says whether the live object took the message', () => {
  test('true once the object has answered, and not before', async () => {
    let answer: () => void = () => {}
    const r = recorder({ tell: () => new Promise<void>((resolve) => void (answer = resolve)) })
    let result: boolean | null = null
    const sent = sendLive(r.ns, { part: 'mail', people: EVERYONE }).then((ok) => void (result = ok))
    await settle()
    expect(result).toBeNull()
    answer()
    await sent
    expect(result as boolean | null).toBe(true)
  })

  test('false, with the reason logged and never the message, when the object refuses or is not a namespace; true where none is bound (nothing to tell)', async () => {
    const quiet = console.warn
    const said: string[] = []
    console.warn = (...a: unknown[]) => void said.push(a.join(' '))
    try {
      expect(await sendLive(recorder({ tell: () => Promise.reject(new Error('refused')) }).ns, { part: 'mail', people: ['a@northfield.example'] })).toBe(false)
      expect(await sendLive({}, { part: 'mail', people: EVERYONE })).toBe(false)
    } finally {
      console.warn = quiet
    }
    expect(said.join('\n')).toContain('refused')
    expect(said.join('\n')).not.toContain('northfield.example')
    expect(await sendLive(undefined, { part: 'mail', people: EVERYONE })).toBe(true)
    expect(await sendLive(null, { part: 'mail', people: EVERYONE })).toBe(true)
  })
})

describe('telling', () => {
  test('goes to the company’s one object by its fixed name, and returns before the object has answered', async () => {
    const r = recorder({ tell: () => new Promise(() => {}) }) // never answers
    const done = tellLive(r.ns, { part: 'mail', people: ['a@northfield.example'] })
    expect(done).toBeUndefined()
    await settle()
    expect(r.names).toEqual([LIVE_NAME])
    expect(r.told).toEqual([{ part: 'mail', people: ['a@northfield.example'] }])
  })

  test('does nothing where no object is bound', () => {
    expect(() => tellLive(undefined, { part: 'mail', people: EVERYONE })).not.toThrow()
    expect(() => tellLive(null, { part: 'mail', people: EVERYONE })).not.toThrow()
  })

  test('a message that cannot be delivered, in any of the ways it can fail, never throws into the change that caused it', async () => {
    const quiet = console.warn
    const warnings: unknown[][] = []
    console.warn = (...a: unknown[]) => void warnings.push(a)
    try {
      expect(() => tellLive({}, { part: 'mail', people: EVERYONE })).not.toThrow() // not a namespace at all
      expect(() =>
        tellLive(
          recorder({
            tell: () => {
              throw new Error('down')
            },
          }).ns,
          { part: 'mail', people: EVERYONE },
        ),
      ).not.toThrow()
      expect(() => tellLive(recorder({ tell: () => Promise.reject(new Error('refused')) }).ns, { part: 'mail', people: EVERYONE })).not.toThrow()
      await settle()
      await settle()
      expect(warnings.length).toBe(3)
      // The reason is logged, the message (who, what) is not.
      expect(JSON.stringify(warnings)).not.toContain('people')
    } finally {
      console.warn = quiet
    }
  })

  test('a Worker request is kept alive until the message is out', async () => {
    const r = recorder()
    const kept: Promise<unknown>[] = []
    tellLive(r.ns, { part: 'documents', people: ['a@northfield.example'] }, (p) => void kept.push(p))
    expect(kept).toHaveLength(1)
    await kept[0]
    expect(r.told).toHaveLength(1)
  })
})

describe('who has the space open', () => {
  test('is what the object says', async () => {
    expect(await openPeople(recorder({ open: () => ['a@northfield.example', 'b@northfield.example'] }).ns)).toEqual(['a@northfield.example', 'b@northfield.example'])
  })

  test('is nobody where it is not bound, does not answer in time, or fails: never a wait and never an error', async () => {
    const quiet = console.warn
    console.warn = () => {}
    try {
      expect(await openPeople(undefined)).toEqual([])
      expect(await openPeople(recorder({ open: () => new Promise(() => {}) }).ns, 20)).toEqual([])
      expect(await openPeople(recorder({ open: () => Promise.reject(new Error('down')) }).ns)).toEqual([])
      expect(await openPeople(recorder({ open: () => 'nonsense' }).ns)).toEqual([])
    } finally {
      console.warn = quiet
    }
  })
})

test('the owners and the whole team are read from the install', () => {
  const install = northfield()
  expect(ownersOf(install).length).toBeGreaterThan(0)
  expect(ownersOf(install).every((a) => install.people.some((p) => p.address === a && install.isOwner(p)))).toBe(true)
  expect(teamOf(install)).toEqual(install.people.map((p) => p.address))
})

describe('a nudge to a bridge', () => {
  test('is a frame with nothing in it, and only the two bridges and Claude’s watchers are machines', () => {
    expect(JSON.parse(machineFrame())).toEqual({ t: 'nudge' })
    // A page reads it as nothing: a machine's frame can never move a screen.
    expect(parseLiveFrame(machineFrame())).toBeNull()
    expect([...LIVE_BRIDGES]).toEqual(['telegram', 'texts'])
    expect([...LIVE_MACHINES]).toEqual(['telegram', 'texts', 'claude'])
    expect(isLiveMachine('texts')).toBe(true)
    expect(isLiveMachine('claude')).toBe(true)
    for (const other of ['mail', '', 7, null, undefined, {}]) expect([other, isLiveMachine(other)]).toEqual([other, false])
  })

  test('a connected chat’s bridge is the machine chat:<id>, for a slug and nothing else', () => {
    for (const ok of ['chat:harbor-chat', 'chat:ab', 'chat:a1-b2']) expect([ok, isLiveMachine(ok)]).toEqual([ok, true])
    for (const bad of ['chat:', 'chat:a', 'chat:Harbor', 'chat:-x', 'chat:x-', 'chat:harbor chat', 'chat:harbor/x', 'chat:harbor:x', 'chats:harbor-chat', `chat:${'a'.repeat(30)}`]) expect([bad, isLiveMachine(bad)]).toEqual([bad, false])
    // It is not one of the fixed machines, so the object's list of bridges is unchanged.
    expect([...LIVE_MACHINES]).toEqual(['telegram', 'texts', 'claude'])
  })

  test('goes to the company’s one object by its fixed name naming the bridge, and returns before the object has answered', async () => {
    const r = recorder({ nudge: () => new Promise(() => {}) })
    nudgeLive(r.ns, 'telegram')
    await settle()
    expect(r.names).toEqual([LIVE_NAME])
    expect(r.nudged).toEqual(['telegram'])
    // It never reaches the pages' side.
    expect(r.told).toEqual([])
  })

  test('is never an error: nothing bound, an object that refuses, or a namespace that is not one', async () => {
    const quiet = console.warn
    console.warn = () => {}
    try {
      expect(() => nudgeLive(undefined, 'texts')).not.toThrow()
      expect(() => nudgeLive(null, 'texts')).not.toThrow()
      expect(() => nudgeLive({}, 'texts')).not.toThrow()
      const kept: Promise<unknown>[] = []
      nudgeLive(recorder({ nudge: () => Promise.reject(new Error('refused')) }).ns, 'texts', (p) => void kept.push(p))
      await expect(kept[0]).resolves.toBeUndefined()
    } finally {
      console.warn = quiet
    }
  })

  test('a Worker request is kept alive until the nudge is out', async () => {
    const r = recorder()
    const kept: Promise<unknown>[] = []
    nudgeLive(r.ns, 'texts', (p) => void kept.push(p))
    expect(kept).toHaveLength(1)
    await kept[0]
    expect(r.nudged).toEqual(['texts'])
  })
})

describe('a bridge’s socket', () => {
  test('is handed to the object with the bridge’s name and no end: its hour is the object’s own, and "present the token again" is not a page’s "sign in again"', async () => {
    const seen: Headers[] = []
    const ns = { idFromName: (n: string) => n, get: () => ({ fetch: async (r: Request) => (seen.push(r.headers), new Response('ok')) }) }
    await openMachineSocket(ns as never, 'texts', 'https://space.northfield.example/agent/texts/api/socket')
    expect(seen[0]?.get('x-live-machine')).toBe('texts')
    expect(seen[0]?.get('upgrade')).toBe('websocket')
    expect(seen[0]?.get('x-live-ends')).toBeNull()
    expect(MACHINE_SOCKET_LIFE_MS).toBe(3_600_000)
    expect(LIVE_CLOSE_PROVE_AGAIN).not.toBe(LIVE_CLOSE_SIGNED_OUT)
  })
})

describe('telling Claude’s watchers of Meet', () => {
  test('asks the one object to nudge the watchers that asked, once, and a Worker request is kept alive until it is out', async () => {
    const r = recorder()
    const kept: Promise<unknown>[] = []
    nudgeMeetWatchers(r.ns, (p) => void kept.push(p))
    expect(kept).toHaveLength(1)
    await kept[0]
    expect(r.meetNudges).toHaveLength(1)
    expect(r.names).toEqual([LIVE_NAME])
    // It is not a nudge of a machine and not a page's message.
    expect(r.nudged).toEqual([])
    expect(r.told).toEqual([])
  })

  test('is never an error: nothing bound, an object that refuses (or has no such method, as an older one), or a namespace that is not one', async () => {
    const quiet = console.warn
    console.warn = () => {}
    try {
      expect(() => nudgeMeetWatchers(undefined)).not.toThrow()
      expect(() => nudgeMeetWatchers(null)).not.toThrow()
      expect(() => nudgeMeetWatchers({})).not.toThrow()
      const kept: Promise<unknown>[] = []
      nudgeMeetWatchers(recorder({ meet: () => Promise.reject(new Error('refused')) }).ns, (p) => void kept.push(p))
      await expect(kept[0]).resolves.toBeUndefined()
      const older = { idFromName: (n: string) => n, get: () => ({}) }
      nudgeMeetWatchers(older, (p) => void kept.push(p))
      await expect(kept[1]).resolves.toBeUndefined()
    } finally {
      console.warn = quiet
    }
  })

  test('a watcher’s socket carries its topic in one header the door sets, only when the door was given a topic', async () => {
    const seen: Headers[] = []
    const ns = { idFromName: (n: string) => n, get: () => ({ fetch: async (r: Request) => (seen.push(r.headers), new Response('ok')) }) }
    await openMachineSocket(ns as never, 'claude', 'https://space.northfield.example/agent/inbox/api/socket?meet=1', [MEET_TOPIC])
    await openMachineSocket(ns as never, 'claude', 'https://space.northfield.example/agent/inbox/api/socket')
    expect(seen[0]?.get(MACHINE_TOPICS_HEADER)).toBe(MEET_TOPIC)
    expect(seen[1]?.get(MACHINE_TOPICS_HEADER)).toBeNull()
  })
})
