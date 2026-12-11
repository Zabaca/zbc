// The live object (src/live-do.ts) and the decisions it applies (src/live-sockets.ts), driven with fake sockets: who a message reaches, that a frame carries no more than the part and the conversation, who has the
// space open, and that the socket closes when the person's sign-in ends. `cloudflare:workers` and the socket pair exist only in the Workers runtime, so they are stood in for (as worker-exports.test.ts does).
// That a real page's real socket reaches this object through the Worker is a live check after a deploy.
import { beforeAll, describe, expect, mock, test } from 'bun:test'
import { EVERYONE, LIVE_CLOSE_PROVE_AGAIN, LIVE_CLOSE_SIGNED_OUT, MACHINE_SOCKET_LIFE_MS, MACHINE_TOPICS_HEADER, MEET_TOPIC, machineFrame } from '@space/workspace'
import { CLAUDE_SOCKETS_MAX, type Attached, type LiveAttachment, type MachineAttachment, attachmentOf, audience, machineAttachmentOf, machinesOf, meetWatchers, nextExpiry, peopleOpen, signInEnded, socketsToReplace } from '../src/live-sockets'

mock.module('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
  WorkerEntrypoint: class {},
}))
;(globalThis as Record<string, unknown>).WebSocketRequestResponsePair = class {
  constructor(
    readonly request: string,
    readonly response: string,
  ) {}
}

const NOW = Date.UTC(2026, 10, 4, 12, 0, 0)
const HOUR = 3_600_000
const TESSA = 'tessa@northfield.example'
const ANA = 'ana@northfield.example'

class FakeSocket {
  sent: string[] = []
  closed: { code: number; reason: string } | null = null
  constructor(private attachment: Attached) {}
  deserializeAttachment() {
    return this.attachment
  }
  attach(a: Attached) {
    this.attachment = a
  }
  serializeAttachment(_a: Attached): void {}
  send(data: string) {
    if (this.closed) throw new Error('closed')
    this.sent.push(data)
  }
  close(code: number, reason: string) {
    this.closed = { code, reason }
  }
}

type LiveObject = {
  fetch(request: Request): Promise<Response>
  tell(raw: unknown): number
  nudge(raw: unknown): number
  nudgeMeetWatchers(): number
  openPeople(): string[]
  webSocketMessage(ws: unknown, message: string): void
  webSocketClose(ws: unknown, code: number, reason: string): void
  alarm(): Promise<void>
}
let LiveDO: new (ctx: unknown, env: unknown) => LiveObject

beforeAll(async () => {
  LiveDO = ((await import('../src/live-do')) as unknown as { LiveDO: typeof LiveDO }).LiveDO
})

function made(sockets: FakeSocket[]) {
  const alarms: number[] = []
  const auto: unknown[] = []
  const ctx = {
    getWebSockets: () => sockets,
    setWebSocketAutoResponse: (pair: unknown) => void auto.push(pair),
    storage: { setAlarm: async (at: number) => void alarms.push(at) },
  }
  return { object: new LiveDO(ctx, {}), alarms, auto }
}

describe('the decisions', () => {
  const a = (person: string, endsAt: number): LiveAttachment => ({ person, endsAt })

  test('a message reaches the people it is for, and everyone when it is for everyone, and never a socket whose sign-in has ended', () => {
    const open = [a(TESSA, NOW + HOUR), a(TESSA, NOW + HOUR), a(ANA, NOW + HOUR), a('gone@northfield.example', NOW - 1)]
    expect(audience(open, { part: 'mail', people: [TESSA] }, NOW)).toHaveLength(2)
    expect(audience(open, { part: 'documents', people: [TESSA, ANA] }, NOW)).toHaveLength(3)
    expect(audience(open, { part: 'calls', people: EVERYONE }, NOW)).toHaveLength(3)
    expect(audience(open, { part: 'mail', people: ['gone@northfield.example'] }, NOW)).toEqual([])
  })

  test('who has the space open is each person once, on any number of tabs, and not one whose sign-in has ended', () => {
    expect(peopleOpen([a(TESSA, NOW + HOUR), a(TESSA, NOW + 2 * HOUR), a(ANA, NOW - 1)], NOW)).toEqual([TESSA])
    expect(peopleOpen([], NOW)).toEqual([])
  })

  test('the next sign-in to end is the earliest, and a sign-in ends exactly at its time', () => {
    expect(nextExpiry([a(TESSA, NOW + 2 * HOUR), a(ANA, NOW + HOUR)], NOW)).toBe(NOW + HOUR)
    // A sign-in that has ended is the alarm's to close and is not waited for again, so the alarm is never set for the past.
    expect(nextExpiry([a(TESSA, NOW - 1), a(ANA, NOW + HOUR)], NOW)).toBe(NOW + HOUR)
    expect(nextExpiry([a(TESSA, NOW - 1), a(ANA, NOW)], NOW)).toBeNull()
    expect(nextExpiry([], NOW)).toBeNull()
    expect(signInEnded(a(TESSA, NOW), NOW)).toBe(true)
    expect(signInEnded(a(TESSA, NOW + 1), NOW)).toBe(false)
  })

  test('the Worker’s two headers make the attachment; anything missing or wrong makes none', () => {
    const h = (o: Record<string, string>) => new Headers(o)
    expect(attachmentOf(h({ 'x-live-person': ' Tessa@Northfield.example ', 'x-live-ends': String(NOW) }))).toEqual({ person: TESSA, endsAt: NOW })
    for (const bad of [{} as Record<string, string>, { 'x-live-person': TESSA }, { 'x-live-ends': String(NOW) }, { 'x-live-person': TESSA, 'x-live-ends': 'soon' }, { 'x-live-person': TESSA, 'x-live-ends': '0' }]) {
      expect([bad, attachmentOf(h(bad))]).toEqual([bad, null])
    }
  })
})

describe('the object', () => {
  test('a page’s socket closing is said in the log with its code and nothing of the person, and a bridge’s is not', () => {
    const lines: string[] = []
    const real = console.log
    console.log = (...a: unknown[]) => void lines.push(a.join(' '))
    try {
      const page = new FakeSocket({ person: TESSA, endsAt: Date.now() + HOUR })
      const bridge = new FakeSocket({ machine: 'telegram', endsAt: Date.now() + HOUR })
      const { object } = made([page, bridge])
      object.webSocketClose(page, 1006, 'gone')
      object.webSocketClose(bridge, 1006, 'gone')
    } finally {
      console.log = real
    }
    expect(lines).toEqual(["live: a page's socket closed with code 1006"])
  })

  test('the page’s ping is answered by the runtime, without waking the object', () => {
    const { auto } = made([])
    expect(auto).toEqual([{ request: 'ping', response: 'pong' }])
  })

  test('tells the pages of the people a message names, a frame with the part and the conversation and nothing more', () => {
    const tessa = new FakeSocket({ person: TESSA, endsAt: Date.now() + HOUR })
    const ana = new FakeSocket({ person: ANA, endsAt: Date.now() + HOUR })
    const { object } = made([tessa, ana])
    expect(object.tell({ part: 'chat', people: [ANA], conversation: 'chat:channel:3' })).toBe(1)
    expect(tessa.sent).toEqual([])
    expect(JSON.parse(ana.sent[0] as string)).toEqual({ t: 'changed', part: 'chat', conversation: 'chat:channel:3' })
    expect(ana.sent[0]).not.toContain('northfield.example')
    expect(object.tell({ part: 'calls', people: EVERYONE })).toBe(2)
  })

  test('a message that is not one tells no one and never throws: the stores do not wait on it', () => {
    const tessa = new FakeSocket({ person: TESSA, endsAt: Date.now() + HOUR })
    const { object } = made([tessa])
    for (const bad of [null, 'mail', {}, { part: 'weather', people: [TESSA] }, { part: 'mail', people: 'all' }]) expect(object.tell(bad)).toBe(0)
    expect(tessa.sent).toEqual([])
  })

  test('a socket that is closing does not stop the others hearing', () => {
    const closing = new FakeSocket({ person: TESSA, endsAt: Date.now() + HOUR })
    closing.closed = { code: 1000, reason: 'bye' }
    const open = new FakeSocket({ person: TESSA, endsAt: Date.now() + HOUR })
    const { object } = made([closing, open])
    expect(object.tell({ part: 'mail', people: [TESSA] })).toBe(1)
    expect(open.sent).toHaveLength(1)
  })

  test('says who has the space open, for meet’s nudge rule', () => {
    const { object } = made([new FakeSocket({ person: TESSA, endsAt: Date.now() + HOUR }), new FakeSocket({ person: TESSA, endsAt: Date.now() + HOUR }), new FakeSocket({ person: ANA, endsAt: Date.now() + HOUR })])
    expect(object.openPeople().sort()).toEqual([ANA, TESSA])
  })

  test('the socket closes when the sign-in ends: the alarm cuts it off and a frame from it is answered the same way, and the others stay', async () => {
    const ended = new FakeSocket({ person: TESSA, endsAt: Date.now() - 1 })
    const live = new FakeSocket({ person: ANA, endsAt: Date.now() + HOUR })
    const { object, alarms } = made([ended, live])
    await object.alarm()
    expect(ended.closed).toEqual({ code: LIVE_CLOSE_SIGNED_OUT, reason: 'Your sign-in ended.' })
    expect(live.closed).toBeNull()
    // The alarm is set again for the next sign-in to end.
    expect(alarms).toHaveLength(1)
    const stale = new FakeSocket({ person: TESSA, endsAt: Date.now() - 1 })
    made([stale]).object.webSocketMessage(stale, 'anything')
    expect(stale.closed?.code).toBe(LIVE_CLOSE_SIGNED_OUT)
    const fresh = new FakeSocket({ person: TESSA, endsAt: Date.now() + HOUR })
    made([fresh]).object.webSocketMessage(fresh, 'anything')
    expect(fresh.closed).toBeNull()
  })

  test('a request that is not a socket upgrade, or that lacks the Worker’s headers, is refused', async () => {
    const { object } = made([])
    expect((await object.fetch(new Request('https://space.northfield.example/api/live'))).status).toBe(426)
    const noHeaders = new Request('https://space.northfield.example/api/live', { headers: { upgrade: 'websocket' } })
    expect((await object.fetch(noHeaders)).status).toBe(400)
    // A sign-in that has already ended opens nothing (the alarm only waits for ones that have not).
    const ended = new Request('https://space.northfield.example/api/live', { headers: { upgrade: 'websocket', 'x-live-person': TESSA, 'x-live-ends': String(Date.now() - 1000) } })
    expect((await object.fetch(ended)).status).toBe(401)
  })
})

describe('a bridge’s socket', () => {
  const m = (machine: MachineAttachment['machine'], endsAt: number): MachineAttachment => ({ machine, endsAt })

  test('the door’s one header makes a bridge’s attachment that ends a fixed hour from now, whatever any end header says; a page’s headers make a page’s, and a request with both or neither makes none', () => {
    const h = (o: Record<string, string>) => new Headers(o)
    expect(machineAttachmentOf(h({ 'x-live-machine': 'telegram' }), NOW)).toEqual({ machine: 'telegram', endsAt: NOW + MACHINE_SOCKET_LIFE_MS })
    expect(MACHINE_SOCKET_LIFE_MS).toBe(HOUR)
    // A token whose assertion ends in 5 seconds (a service token's is minted per request) does not shorten it, and nothing a caller sends can lengthen it.
    expect(machineAttachmentOf(h({ 'x-live-machine': 'texts', 'x-live-ends': String(NOW + 5000) }), NOW)).toEqual({ machine: 'texts', endsAt: NOW + MACHINE_SOCKET_LIFE_MS })
    expect(machineAttachmentOf(h({ 'x-live-machine': 'texts', 'x-live-ends': String(NOW + 10 * HOUR) }), NOW)).toEqual({ machine: 'texts', endsAt: NOW + MACHINE_SOCKET_LIFE_MS })
    for (const bad of [{} as Record<string, string>, { 'x-live-machine': 'mail' }, { 'x-live-machine': '' }, { 'x-live-ends': String(NOW) }]) {
      expect([bad, machineAttachmentOf(h(bad), NOW)]).toEqual([bad, null])
    }
    // A connected chat's bridge is a machine of its own, held alone as the other bridges are.
    expect(machineAttachmentOf(h({ 'x-live-machine': 'chat:harbor-chat' }), NOW)).toEqual({ machine: 'chat:harbor-chat', endsAt: NOW + MACHINE_SOCKET_LIFE_MS })
    expect(machineAttachmentOf(h({ 'x-live-machine': 'chat:Harbor Chat' }), NOW)).toBeNull()
    expect(socketsToReplace([m('chat:harbor-chat', NOW + HOUR), m('chat:dock-chat', NOW + HOUR)], 'chat:harbor-chat', NOW)).toEqual([m('chat:harbor-chat', NOW + HOUR)])
    // A header a page could send cannot make a page into a bridge, nor a bridge's request into a page.
    expect(attachmentOf(h({ 'x-live-machine': 'telegram', 'x-live-ends': String(NOW) }))).toBeNull()
    expect(machineAttachmentOf(h({ 'x-live-person': TESSA, 'x-live-ends': String(NOW) }), NOW)).toBeNull()
  })

  test('a page’s message never reaches a bridge, and the people open are pages only', () => {
    const open: Attached[] = [{ person: TESSA, endsAt: NOW + HOUR }, m('telegram', NOW + HOUR), m('texts', NOW + HOUR)]
    expect(audience(open, { part: 'mail', people: [TESSA] }, NOW)).toEqual([{ person: TESSA, endsAt: NOW + HOUR }])
    expect(audience(open, { part: 'calls', people: EVERYONE }, NOW)).toHaveLength(1)
    expect(peopleOpen(open, NOW)).toEqual([TESSA])
  })

  test('a nudge reaches the sockets of that bridge only, and not one whose sign-in has ended', () => {
    const open: Attached[] = [{ person: TESSA, endsAt: NOW + HOUR }, m('telegram', NOW + HOUR), m('texts', NOW + HOUR), m('telegram', NOW - 1)]
    expect(machinesOf(open, 'telegram', NOW)).toEqual([m('telegram', NOW + HOUR)])
    expect(machinesOf(open, 'texts', NOW)).toEqual([m('texts', NOW + HOUR)])
  })

  test('a bridge’s sign-in is waited for by the same alarm as a page’s', () => {
    expect(nextExpiry([{ person: TESSA, endsAt: NOW + 2 * HOUR }, m('texts', NOW + HOUR)], NOW)).toBe(NOW + HOUR)
    expect(signInEnded(m('texts', NOW), NOW)).toBe(true)
  })

  test('a nudge sends the named bridge one frame with nothing in it, and a page nothing', () => {
    const page = new FakeSocket({ person: TESSA, endsAt: Date.now() + HOUR })
    const telegram = new FakeSocket(m('telegram', Date.now() + HOUR))
    const texts = new FakeSocket(m('texts', Date.now() + HOUR))
    const { object } = made([page, telegram, texts])
    expect(object.nudge('telegram')).toBe(1)
    expect(telegram.sent).toEqual([machineFrame()])
    expect(texts.sent).toEqual([])
    expect(page.sent).toEqual([])
    expect(object.nudge('texts')).toBe(1)
    expect(texts.sent).toEqual([machineFrame()])
  })

  test('a page’s message does not reach a bridge’s socket through tell either', () => {
    const page = new FakeSocket({ person: TESSA, endsAt: Date.now() + HOUR })
    const telegram = new FakeSocket(m('telegram', Date.now() + HOUR))
    const { object } = made([page, telegram])
    expect(object.tell({ part: 'mail', people: EVERYONE })).toBe(1)
    expect(telegram.sent).toEqual([])
  })

  test('a nudge that is not a bridge’s name tells no one and never throws; a closing socket does not stop the other', () => {
    const telegram = new FakeSocket(m('telegram', Date.now() + HOUR))
    const { object } = made([telegram])
    for (const bad of [null, 'mail', 7, {}, 'Telegram']) expect(object.nudge(bad)).toBe(0)
    expect(telegram.sent).toEqual([])
    const closing = new FakeSocket(m('telegram', Date.now() + HOUR))
    closing.closed = { code: 1000, reason: 'bye' }
    const open = new FakeSocket(m('telegram', Date.now() + HOUR))
    expect(made([closing, open]).object.nudge('telegram')).toBe(1)
  })

  test('a bridge’s socket is told to present its token again when its hour is up, a page’s is told its sign-in ended, and the others stay', async () => {
    const hourUp = new FakeSocket(m('telegram', Date.now() - 1))
    const page = new FakeSocket({ person: TESSA, endsAt: Date.now() - 1 })
    const live = new FakeSocket(m('texts', Date.now() + HOUR))
    await made([hourUp, page, live]).object.alarm()
    expect(hourUp.closed).toEqual({ code: LIVE_CLOSE_PROVE_AGAIN, reason: 'Present the token again.' })
    expect(page.closed).toEqual({ code: LIVE_CLOSE_SIGNED_OUT, reason: 'Your sign-in ended.' })
    expect(live.closed).toBeNull()
  })

  test('a bridge’s socket opened by a token whose assertion ends in 5 seconds stays open past that, is not cut by the alarm then, and ends at its hour', async () => {
    // The door passes the bridge's name and nothing about the token's end; the object makes the socket's end itself. A real upgrade needs the runtime's socket pair, which a fake gives here.
    const sockets: FakeSocket[] = []
    const server = new FakeSocket({ machine: 'telegram', endsAt: 0 })
    server.serializeAttachment = (a: Attached) => {
      server.attach(a)
      sockets.push(server)
    }
    ;(globalThis as Record<string, unknown>).WebSocketPair = class {
      0 = {}
      1 = server
    }
    const alarms: number[] = []
    const ctx = {
      getWebSockets: () => sockets,
      setWebSocketAutoResponse: () => {},
      acceptWebSocket: () => {},
      storage: { setAlarm: async (at: number) => void alarms.push(at) },
    }
    const object = new LiveDO(ctx, {})
    const before = Date.now()
    const request = new Request('https://space.northfield.example/agent/telegram/api/socket', { headers: { upgrade: 'websocket', 'x-live-machine': 'telegram', 'x-live-ends': String(before + 5000) } })
    try {
      await object.fetch(request)
    } catch {
      // Bun cannot make a 101 response; what matters is what the object kept on the socket and asked of the alarm, which happen before it.
    }
    const kept = server.deserializeAttachment() as MachineAttachment
    expect(kept.machine).toBe('telegram')
    expect(kept.endsAt).toBeGreaterThanOrEqual(before + MACHINE_SOCKET_LIFE_MS)
    expect(alarms[0]).toBe(kept.endsAt) // the alarm waits for the hour, not for the 5 seconds
    // Ten seconds on (past the 5 the token had): the bridge is still nudged and the alarm cuts nothing.
    const realNow = Date.now
    Date.now = () => before + 10_000
    try {
      expect(object.nudge('telegram')).toBe(1)
      await object.alarm()
    } finally {
      Date.now = realNow
    }
    expect(server.closed).toBeNull()
    // At its hour the alarm tells it to present the token again.
    Date.now = () => before + MACHINE_SOCKET_LIFE_MS + 1
    try {
      await object.alarm()
    } finally {
      Date.now = realNow
    }
    expect(server.closed).toEqual({ code: LIVE_CLOSE_PROVE_AGAIN, reason: 'Present the token again.' })
  })

  test('a request for a bridge’s socket that is not an upgrade, or names no bridge or an unknown one, is refused', async () => {
    const { object } = made([])
    const url = 'https://space.northfield.example/agent/telegram/api/socket'
    expect((await object.fetch(new Request(url))).status).toBe(426)
    expect((await object.fetch(new Request(url, { headers: { upgrade: 'websocket' } }))).status).toBe(400)
    expect((await object.fetch(new Request(url, { headers: { upgrade: 'websocket', 'x-live-machine': 'mail' } }))).status).toBe(400)
  })
})

describe('Claude’s watchers’ sockets', () => {
  const m = (machine: 'telegram' | 'texts' | 'claude', endsAt: number): MachineAttachment => ({ machine, endsAt })

  test('a mail notice sends each of Claude’s watchers one frame with nothing in it, whoever the notice is for, and any other part sends none', () => {
    const page = new FakeSocket({ person: TESSA, endsAt: Date.now() + HOUR })
    const one = new FakeSocket(m('claude', Date.now() + HOUR))
    const two = new FakeSocket(m('claude', Date.now() + HOUR))
    const telegram = new FakeSocket(m('telegram', Date.now() + HOUR))
    const { object } = made([page, one, two, telegram])
    // The answer is how many PAGES were told; the watchers hear the notice besides.
    expect(object.tell({ part: 'mail', people: [ANA] })).toBe(0)
    expect(one.sent).toEqual([machineFrame()])
    expect(two.sent).toEqual([machineFrame()])
    expect(page.sent).toEqual([])
    expect(telegram.sent).toEqual([])
    expect(object.tell({ part: 'mail', people: EVERYONE })).toBe(1)
    expect(one.sent).toEqual([machineFrame(), machineFrame()])
    // A change to anything but mail is not a thing for a watcher of the inbox.
    for (const part of ['chat', 'calls', 'documents', 'knowledge', 'calendar', 'clients']) object.tell({ part, people: EVERYONE })
    expect(one.sent).toHaveLength(2)
    // And a watcher's frame is a nudge, which a page reads as nothing.
    expect(JSON.parse(machineFrame())).toEqual({ t: 'nudge' })
  })

  test('a nudge to Claude reaches its watchers only, and not one whose hour is up', () => {
    const open: Attached[] = [{ person: TESSA, endsAt: NOW + HOUR }, m('claude', NOW + HOUR), m('telegram', NOW + HOUR), m('claude', NOW - 1)]
    expect(machinesOf(open, 'claude', NOW)).toEqual([m('claude', NOW + HOUR)])
    expect(audience(open, { part: 'mail', people: EVERYONE }, NOW)).toEqual([{ person: TESSA, endsAt: NOW + HOUR }])
    expect(peopleOpen(open, NOW)).toEqual([TESSA])
    const watcher = new FakeSocket(m('claude', Date.now() + HOUR))
    const bridge = new FakeSocket(m('telegram', Date.now() + HOUR))
    const { object } = made([watcher, bridge])
    expect(object.nudge('claude')).toBe(1)
    expect(watcher.sent).toEqual([machineFrame()])
    expect(bridge.sent).toEqual([])
  })

  test('a new watcher replaces none of the others, as a bridge’s new socket replaces its old one; past the bound the oldest are let go', () => {
    const sockets: Attached[] = [m('claude', NOW + 1 * HOUR), m('claude', NOW + 2 * HOUR), m('telegram', NOW + 1 * HOUR), m('telegram', NOW + 2 * HOUR)]
    expect(socketsToReplace(sockets, 'telegram', NOW)).toEqual([m('telegram', NOW + 1 * HOUR), m('telegram', NOW + 2 * HOUR)])
    expect(socketsToReplace(sockets, 'claude', NOW)).toEqual([])
    const crowd: Attached[] = Array.from({ length: CLAUDE_SOCKETS_MAX + 2 }, (_, n) => m('claude', NOW + (n + 1) * 1000))
    // The new socket is one of the bound: of those already open, the oldest past `bound - 1` go.
    expect(socketsToReplace(crowd, 'claude', NOW)).toEqual(crowd.slice(0, 3))
    expect(CLAUDE_SOCKETS_MAX).toBe(8)
  })

  test('an upgrade the Claude door handed on is kept as Claude’s watcher for a fixed hour, and the older watchers stay open', async () => {
    const older = new FakeSocket(m('claude', Date.now() + HOUR))
    const sockets: FakeSocket[] = [older]
    const server = new FakeSocket({ machine: 'claude', endsAt: 0 })
    server.serializeAttachment = (a: Attached) => {
      server.attach(a)
      sockets.push(server)
    }
    ;(globalThis as Record<string, unknown>).WebSocketPair = class {
      0 = {}
      1 = server
    }
    const ctx = {
      getWebSockets: () => sockets,
      setWebSocketAutoResponse: () => {},
      acceptWebSocket: () => {},
      storage: { setAlarm: async () => {} },
    }
    const object = new LiveDO(ctx, {})
    const before = Date.now()
    try {
      await object.fetch(new Request('https://space.northfield.example/agent/inbox/api/socket', { headers: { upgrade: 'websocket', 'x-live-machine': 'claude' } }))
    } catch {
      // Bun cannot make a 101 response; what the object kept on the socket is what matters.
    }
    const kept = server.deserializeAttachment() as MachineAttachment
    expect(kept.machine).toBe('claude')
    expect(kept.endsAt).toBeGreaterThanOrEqual(before + MACHINE_SOCKET_LIFE_MS)
    expect(older.closed).toBeNull()
    // The hour is up: told to present the token again, as a bridge is.
    const expired = new FakeSocket(m('claude', Date.now() - 1))
    await made([expired]).object.alarm()
    expect(expired.closed).toEqual({ code: LIVE_CLOSE_PROVE_AGAIN, reason: 'Present the token again.' })
  })
})

describe('Claude’s watchers that asked to hear of Meet', () => {
  const watcher = (endsAt: number, meet = false): MachineAttachment => ({ machine: 'claude', endsAt, ...(meet && { meet: true as const }) })

  test('a socket is a Meet watcher only when its upgrade named the topic and it is Claude’s; nothing else the request carries counts', () => {
    const header = (machine: string, topics?: string) => new Headers({ 'x-live-machine': machine, ...(topics !== undefined && { [MACHINE_TOPICS_HEADER]: topics }) })
    expect(machineAttachmentOf(header('claude', MEET_TOPIC), NOW)).toEqual({ machine: 'claude', endsAt: NOW + MACHINE_SOCKET_LIFE_MS, meet: true })
    expect(machineAttachmentOf(header('claude'), NOW)).toEqual({ machine: 'claude', endsAt: NOW + MACHINE_SOCKET_LIFE_MS })
    expect(machineAttachmentOf(header('claude', 'mail'), NOW)).toEqual({ machine: 'claude', endsAt: NOW + MACHINE_SOCKET_LIFE_MS })
    // A bridge that somehow carried the topic is a bridge, nudged as it always was.
    expect(machineAttachmentOf(header('telegram', MEET_TOPIC), NOW)).toEqual({ machine: 'telegram', endsAt: NOW + MACHINE_SOCKET_LIFE_MS })
  })

  test('a Meet nudge reaches the Claude watchers that asked, and not a watcher that asked for mail alone, a bridge, a page or a watcher whose hour is up', () => {
    const asked = new FakeSocket(watcher(Date.now() + HOUR, true))
    const mailOnly = new FakeSocket(watcher(Date.now() + HOUR))
    const bridge = new FakeSocket({ machine: 'telegram', endsAt: Date.now() + HOUR })
    const page = new FakeSocket({ person: TESSA, endsAt: Date.now() + HOUR })
    const over = new FakeSocket(watcher(Date.now() - 1, true))
    const { object } = made([asked, mailOnly, bridge, page, over])
    expect(object.nudgeMeetWatchers()).toBe(1)
    expect(asked.sent).toEqual([machineFrame()])
    for (const quiet of [mailOnly, bridge, page, over]) expect(quiet.sent).toEqual([])
    expect(meetWatchers([watcher(NOW + HOUR, true), watcher(NOW + HOUR), watcher(NOW - 1, true)], NOW)).toEqual([watcher(NOW + HOUR, true)])
  })

  test('a mail notice still reaches every watcher, the ones that asked for Meet among them, and a Meet nudge is the same frame', () => {
    const asked = new FakeSocket(watcher(Date.now() + HOUR, true))
    const mailOnly = new FakeSocket(watcher(Date.now() + HOUR))
    const { object } = made([asked, mailOnly])
    object.tell({ part: 'mail', people: EVERYONE })
    expect(asked.sent).toEqual([machineFrame()])
    expect(mailOnly.sent).toEqual([machineFrame()])
    // A chat notice for the pages is not a Meet nudge: the stores tell it separately, after they know it is one the watch reports.
    object.tell({ part: 'chat', people: EVERYONE })
    expect(asked.sent).toHaveLength(1)
    expect(object.nudgeMeetWatchers()).toBe(1)
    expect(asked.sent).toEqual([machineFrame(), machineFrame()])
    expect(mailOnly.sent).toHaveLength(1)
  })

  test('a socket that cannot be sent to is skipped, never an error', () => {
    const gone = new FakeSocket(watcher(Date.now() + HOUR, true))
    gone.close(1000, 'gone')
    const live = new FakeSocket(watcher(Date.now() + HOUR, true))
    const { object } = made([gone, live])
    expect(object.nudgeMeetWatchers()).toBe(1)
    expect(live.sent).toEqual([machineFrame()])
  })

  test('an upgrade that named the topic is kept with it on the socket, for the object to read after it sleeps', async () => {
    const server = new FakeSocket({ machine: 'claude', endsAt: 0 })
    ;(globalThis as Record<string, unknown>).WebSocketPair = class {
      0 = {}
      1 = server
    }
    const ctx = { getWebSockets: () => [server], setWebSocketAutoResponse: () => {}, acceptWebSocket: () => {}, storage: { setAlarm: async () => {} } }
    server.serializeAttachment = (a: Attached) => server.attach(a)
    try {
      await new LiveDO(ctx, {}).fetch(new Request('https://space.northfield.example/agent/inbox/api/socket?meet=1', { headers: { upgrade: 'websocket', 'x-live-machine': 'claude', [MACHINE_TOPICS_HEADER]: MEET_TOPIC } }))
    } catch {
      // Bun cannot make a 101 response; what the object kept on the socket is what matters.
    }
    expect((server.deserializeAttachment() as MachineAttachment).meet).toBe(true)
  })
})
