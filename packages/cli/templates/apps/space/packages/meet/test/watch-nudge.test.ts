// What makes Claude's watch read Meet at once (the space's ADR 0027, decision 8, amended): the Workspace object nudges the watchers that asked for Meet after it stores a message the watch reports for the owner (and after a send of
// the owner's changes state), and the chats' rules say when a chat's state moved. Over the real core, the real chats core and one SQL; the object's own telling (the live object, the sockets) is in the space's tests, and that a real
// watcher's real socket is nudged by a real message is the hand test.
import { beforeEach, describe, expect, test } from 'bun:test'
import { createInstall } from '@space/workspace'
import declaration from '../../workspace/northfield/workspace.json'
import { SEND_UNTAKEN_MS } from '../src/chat-sends'
import { ChatsCore, chatsClient, invokeChats } from '../src/chats'
import { type SpaceMeetDeps, spaceMeet } from '../src/space-meet'
import type { Effect } from '../src/workspace'
import { watchedMessage } from '../src/workspace-live'
import { ANA, BEN, OWNER, harness, signedAs } from './helpers'

const CHAT = 'harbor-chat'
const OTHER = 'harbor-two'
const MIN = 60_000

const install = createInstall({
  ...declaration,
  people: [
    { address: OWNER, name: 'Tessa Field', role: 'owner' },
    { address: ANA, name: 'Ana', role: 'member' },
    { address: BEN, name: 'Ben', role: 'member' },
  ],
  phone: { people: { [OWNER]: { emergencyNumber: 'line' } } },
  connectedChats: [
    { id: CHAT, name: 'Harbor Chat', person: OWNER, people: [ANA], path: '/agent/chat-harbor' },
    { id: OTHER, name: 'Harbor Two', person: ANA, people: [BEN], path: '/agent/chat-harbor-two' },
  ],
  switches: { ...declaration.switches, connectedChats: true },
})

async function setup() {
  const h = await harness({ devBypass: false, install })
  const moved: string[] = []
  const chats = new ChatsCore(
    h.workspaceSql,
    () => install,
    h.workspaceCore.chatsDesk(
      () => {},
      () => moved.push('moved'),
    ),
  )
  const deps: SpaceMeetDeps = {
    install,
    workspace: h.deps.workspace,
    room: h.deps.room,
    ledger: h.deps.ledger,
    appOrigin: h.deps.appOrigin,
    mailer: h.deps.mailer,
    now: () => h.clock.now,
    randomBytes: h.deps.randomBytes,
    chats: () => chatsClient((method, args) => invokeChats(chats, method, args)),
  }
  const meet = spaceMeet(deps)
  const as = async (email: string) => signedAs(install, email, Math.floor(h.clock.now / 1000) + 3600)
  const door = (chat: string, call: string, body: unknown) => chats.door(chat, call, body, h.clock.now) as { status: number; body: any }
  const room = (id: string) => ({ id, kind: 'channel', name: 'general', link: `https://chat.example/${id}` })
  let n = 0
  const msg = (roomId: string, over: Record<string, unknown> = {}) => ({ roomId, id: `m${++n}`, at: new Date(h.clock.now - 1000).toISOString(), author: { id: 'U9', name: 'Rosa', kind: 'person' }, text: 'hello there', ...over })
  const push = (chat: string, account: string, roomId: string, over: Record<string, unknown> = {}) => door(chat, 'push', { account: { id: account }, history: false, rooms: [room(roomId)], messages: [msg(roomId, over)] })
  /** What the Workspace object does after a call: the effects it queued, and whether it would nudge the owner's watch for them. */
  const effects = () => h.workspaceCore.takeOutbox() as Effect[]
  const delivered = () => h.delivered.splice(0).map((d) => ({ t: 'deliver' as const, people: d.people, change: d.change })) as Effect[]
  const nudges = (list: Effect[]) => watchedMessage(list, (people, conv) => h.workspaceCore.liveTargets(people, conv), OWNER)
  return { h, chats, meet, as, door, push, effects, delivered, nudges, moved }
}

let s: Awaited<ReturnType<typeof setup>>
beforeEach(async () => {
  s = await setup()
  // The first pushes open the rooms; what they queued is not under test.
  expect(s.push(CHAT, 'A1', 'C1').status).toBe(200)
  expect(s.push(OTHER, 'A2', 'C2').status).toBe(200)
  expect(s.door(CHAT, 'work', { account: { id: 'A1' }, sends: true }).status).toBe(200)
  s.effects()
  s.moved.length = 0
})

describe('a stored message the watch reports for the owner nudges it', () => {
  test('a new message from someone else in a chat the owner listens as', () => {
    expect(s.push(CHAT, 'A1', 'C1').status).toBe(200)
    expect(s.nudges(s.effects())).toBe(true)
  })

  test('a push of nothing but history writes no change, so nothing nudges', () => {
    const old = { roomId: 'C1', id: 'old1', at: new Date(s.h.clock.now - 5000).toISOString(), author: { id: 'U9', name: 'Rosa', kind: 'person' }, text: 'older' }
    expect(s.door(CHAT, 'push', { account: { id: 'A1' }, history: true, rooms: [{ id: 'C1', kind: 'channel', name: 'general' }], messages: [old] }).status).toBe(200)
    expect(s.nudges(s.effects())).toBe(false)
  })

  test('a message in a chat another person listens as, whose rooms the owner is not in, does not', () => {
    expect(s.push(OTHER, 'A2', 'C2').status).toBe(200)
    expect(s.nudges(s.effects())).toBe(false)
  })

  test('a message from a teammate in Meet’s own channel the owner is in does, and one in a room the owner is not in does not', async () => {
    const ownerId = s.h.workspaceSql.all<{ id: string }>('SELECT id FROM people WHERE email = ?', OWNER)[0]?.id as string
    const dm = (await s.meet.post(await s.as(ANA), { key: 'compose-key-aaaaaaaa', target: { personId: ownerId }, text: 'hi Tessa' })) as { ok: boolean; value: { conversationId: number } }
    expect(dm.ok).toBe(true)
    // The harness's workspace drains the outbox itself, as the object's adapter does, and keeps what it delivered.
    expect(s.nudges(s.delivered())).toBe(true)
    const lone = (await s.meet.createChannel(await s.as(ANA), { key: 'compose-key-bbbbbbbb', name: 'ana-only', privacy: 'private' })) as { ok: boolean; value: { conversationId: number } }
    s.delivered()
    await s.meet.post(await s.as(ANA), { key: 'compose-key-cccccccc', target: { conversationId: lone.value.conversationId }, text: 'not for the owner' })
    expect(s.nudges(s.delivered())).toBe(false)
  })

  test('an edit is not a message the watch tells of, and does not nudge', () => {
    expect(s.push(CHAT, 'A1', 'C1', { id: 'e1', text: 'first words' }).status).toBe(200)
    s.effects()
    const edited = s.door(CHAT, 'events', { account: { id: 'A1' }, edits: [{ roomId: 'C1', id: 'e1', text: 'second words', at: new Date(s.h.clock.now).toISOString() }], deletions: [] })
    expect(edited.status).toBe(200)
    const list = s.effects()
    expect(list.some((e) => e.t === 'deliver' && e.change.kind === 'edit')).toBe(true)
    expect(s.nudges(list)).toBe(false)
  })

  test('a send of the owner’s that did not go is a message update delivered to the owner, so it nudges', async () => {
    const conv = s.h.workspaceSql.all<{ id: number }>('SELECT id FROM conversations WHERE source = ?', CHAT)[0]?.id as number
    const posted = await s.meet.post(await s.as(OWNER), { key: 'compose-key-dddddddd', target: { conversationId: conv }, text: 'words' } as never)
    expect(posted.ok).toBe(true)
    s.effects()
    // Nothing takes the send; the sweep fails it after the wait, and that is a change the owner's watch tells of.
    s.h.clock.now += SEND_UNTAKEN_MS + MIN
    s.h.workspaceCore.sweepAllSends(s.h.clock.now)
    expect(s.nudges(s.effects())).toBe(true)
  })

  test('nothing is nudged for no changes, and the owner’s address is matched in any case', () => {
    expect(s.nudges([])).toBe(false)
    expect(s.push(CHAT, 'A1', 'C1').status).toBe(200)
    const list = s.effects()
    expect(watchedMessage(list, (people, conv) => s.h.workspaceCore.liveTargets(people, conv), ` ${OWNER.toUpperCase()} `)).toBe(true)
  })
})

describe('a chat’s state moving nudges the watch, for the owner’s chats only', () => {
  test('a bridge reporting another state, or the same state from another time, is a move; the same report again is not', () => {
    const status = (over: Record<string, unknown>) => s.door(CHAT, 'status', { account: { id: 'A1' }, ...over })
    expect(status({ state: 'live' }).status).toBe(200)
    expect(s.moved).toEqual([])
    expect(status({ state: 'catching-up', since: new Date(s.h.clock.now).toISOString() }).status).toBe(200)
    expect(s.moved).toHaveLength(1)
    expect(status({ state: 'catching-up', since: new Date(s.h.clock.now).toISOString() }).status).toBe(200)
    expect(s.moved).toHaveLength(1)
    expect(status({ state: 'signed-out', reason: 'SESSION_ENDED' }).status).toBe(200)
    expect(s.moved).toHaveLength(2)
    expect(status({ state: 'live' }).status).toBe(200)
    expect(s.moved).toHaveLength(3)
  })

  test('pausing and resuming a chat is a move, and pausing it twice is one', () => {
    expect(s.chats.pauseBy(OWNER, CHAT, true, s.h.clock.now).paused).toBe(true)
    expect(s.moved).toHaveLength(1)
    s.chats.pauseBy(OWNER, CHAT, true, s.h.clock.now)
    expect(s.moved).toHaveLength(1)
    s.chats.pauseBy(OWNER, CHAT, false, s.h.clock.now)
    expect(s.moved).toHaveLength(2)
  })

  test('a chat another person listens as is not in the owner’s feed, so its state moving nudges nothing', () => {
    expect(s.door(OTHER, 'status', { account: { id: 'A2' }, state: 'signed-out' }).status).toBe(200)
    s.chats.pauseBy(ANA, OTHER, true, s.h.clock.now)
    expect(s.moved).toEqual([])
  })
})
