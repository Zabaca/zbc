// Claude's side of a connected chat (docs/adr/0013), at Meet's face for Claude's door over the real core, the real chats core and one SQL: what the owner's Claude reads, the drafts it leaves, and the send it makes on the owner's
// instruction. The rules that matter: Claude acts only as the owner and only where the chat listens as the owner; it changes only its own drafts; a send is the person's own claim (the same gate, offered once), once, and marked as
// instructed; and a draft the owner changed after the instruction is not sent.
import { beforeEach, describe, expect, test } from 'bun:test'
import { createInstall, MEET_FOR_CLAUDE_METHODS, MEET_SENT_LOG_ID_BASE, type MeetPosted, type SpaceReply } from '@space/workspace'
import declaration from '../../workspace/northfield/workspace.json'
import { SENDS_FRESH_MS } from '../src/chat-sends'
import { ChatsCore } from '../src/chats'
import { chatSentLog, claudeMeet, type SpaceMeetDeps, spaceMeet } from '../src/space-meet'
import { ANA, BEN, OWNER, harness, signedAs } from './helpers'

const CHAT = 'harbor-chat'
const ANAS = 'ana-chat'
const MIN = 60_000

const install = createInstall({
  ...declaration,
  people: [
    { address: OWNER, name: 'Tessa', role: 'owner' },
    { address: ANA, name: 'Ana', role: 'member' },
    { address: BEN, name: 'Ben', role: 'member' },
  ],
  phone: { people: { [OWNER]: { emergencyNumber: 'line' } } },
  connectedChats: [
    { id: CHAT, name: 'Harbor Chat', person: OWNER, people: [ANA], path: '/agent/chat-harbor' },
    { id: ANAS, name: 'Ana Chat', person: ANA, path: '/agent/chat-ana' },
  ],
  switches: { ...declaration.switches, connectedChats: true },
})

async function setup() {
  const h = await harness({ devBypass: false, install })
  const deps: SpaceMeetDeps = { install, workspace: h.deps.workspace, room: h.deps.room, ledger: h.deps.ledger, appOrigin: h.deps.appOrigin, mailer: h.deps.mailer, now: () => h.clock.now, randomBytes: h.deps.randomBytes }
  const meet = spaceMeet(deps)
  const claude = claudeMeet(deps)
  const sentLog = chatSentLog(deps)
  const chats = new ChatsCore(h.workspaceSql, () => install, h.workspaceCore.chatsDesk(() => {}))
  const as = async (email: string) => signedAs(install, email, Math.floor(h.clock.now / 1000) + 3600)
  const door = (call: string, body: unknown, chat = CHAT) => chats.door(chat, call, body, h.clock.now) as { status: number; body: any }
  const room = (id: string, over: Record<string, unknown> = {}) => ({ id, kind: 'channel', name: 'general', link: `https://chat.example/${id}`, ...over })
  let n = 0
  const msg = (roomId: string, over: Record<string, unknown> = {}) => ({ roomId, id: `m${++n}`, at: new Date(h.clock.now - 1000).toISOString(), author: { id: 'U9', name: 'Rosa', kind: 'person' }, text: 'hello there', ...over })
  const push = (rooms: unknown[], messages: unknown[], chat = CHAT, account = 'A1') => door('push', { account: { id: account }, history: false, rooms, messages }, chat)
  const work = (over: Record<string, unknown> = {}, chat = CHAT, account = 'A1') => door('work', { account: { id: account }, sends: true, ...over }, chat)
  return { h, meet, claude, sentLog, chats, as, door, room, msg, push, work }
}

const ok = <T>(r: SpaceReply<T>): T => {
  expect(r).toMatchObject({ ok: true })
  return (r as { value: T }).value
}
const refusal = (r: unknown) => r as { ok: false; kind: string; reason: string; message: string }

let s: Awaited<ReturnType<typeof setup>>
let conv: number
let anaConv: number
const rows = <T = any>(q: string, ...p: unknown[]): T[] => s.h.workspaceSql.all<T>(q, ...p)
const audit = () => rows<{ actor: string; action: string; detail: string | null }>('SELECT actor, action, detail FROM chat_audit ORDER BY id')
const SAID = () => s.h.clock.now - MIN

beforeEach(async () => {
  s = await setup()
  expect(s.push([s.room('C1')], [s.msg('C1', { id: 'root1', text: 'the first message about the harbor' })]).status).toBe(200)
  expect(s.work().status).toBe(200)
  expect(s.push([s.room('A1', { name: 'ana-private' })], [s.msg('A1', { id: 'a1', text: 'a message only Ana reads' })], ANAS).status).toBe(200)
  expect(s.work({}, ANAS).status).toBe(200)
  conv = rows<{ id: number }>(`SELECT id FROM conversations WHERE source = ?`, CHAT)[0]?.id as number
  anaConv = rows<{ id: number }>(`SELECT id FROM conversations WHERE source = ?`, ANAS)[0]?.id as number
})

describe('the contract', () => {
  test('the face has exactly the pinned methods', () => {
    expect(Object.keys(s.claude).sort()).toEqual([...MEET_FOR_CLAUDE_METHODS].sort())
  })
})

describe('reading: what the owner may read, and no more', () => {
  test('the conversations are the owner’s: their chat is listed, the chat that listens as Ana is not, and no phone or calls', async () => {
    const all = ok(await s.claude.conversations())
    expect(all.connected?.map((c) => c.conversationId)).toEqual([conv])
    expect(all).not.toHaveProperty('phone')
    expect(all).not.toHaveProperty('calls')
  })

  test('a room of another person’s chat is not found, in history, in a thread and in a search of it', async () => {
    expect(refusal(await s.claude.history(anaConv))).toMatchObject({ reason: 'not-found' })
    expect(refusal(await s.claude.thread(anaConv, 1))).toMatchObject({ reason: 'not-found' })
    expect(refusal(await s.claude.search({ words: 'only Ana reads', conversationId: anaConv }))).toMatchObject({ reason: 'not-found' })
    const hits = ok(await s.claude.search({ words: 'only Ana reads' })).hits
    expect(hits).toEqual([])
  })

  test('the owner’s room reads in pages and a search finds its words; reading marks nothing read', async () => {
    const before = ok(await s.claude.conversations()).connected?.[0]?.unread
    const page = ok(await s.claude.history(conv))
    expect(page.messages.map((m) => m.text)).toContain('the first message about the harbor')
    const found = ok(await s.claude.search({ words: 'about the harbor' }))
    expect(found.hits).toHaveLength(1)
    expect(ok(await s.claude.conversations()).connected?.[0]?.unread).toBe(before)
  })
})

describe('a draft Claude leaves', () => {
  const make = (text = 'on my way', over: Record<string, unknown> = {}) => s.claude.makeChatDraft({ conversationId: conv, text, ...over } as never)

  test('is made by Claude, shown to the person the chat listens as, and recorded without its words', async () => {
    const made = ok(await make())
    expect(made).toMatchObject({ text: 'on my way', madeBy: 'claude', changedBy: 'claude', revision: 1, threadId: null, conversationId: conv })
    expect(ok(await s.meet.chatDrafts(await s.as(OWNER), conv))).toEqual([expect.objectContaining({ id: made.id, madeBy: 'claude' })])
    expect(ok(await s.meet.chatDrafts(await s.as(ANA), conv))).toEqual([])
    expect(audit()).toContainEqual({ actor: 'claude', action: 'draft.make', detail: null })
    expect(JSON.stringify(audit())).not.toContain('on my way')
    expect(rows(`SELECT * FROM chat_sends`)).toEqual([])
  })

  test('goes into a thread when it names one, and not into a message that is not there', async () => {
    const root = ok(await s.claude.history(conv)).messages[0]
    expect(ok(await make('a thread answer', { threadId: root?.id }))).toMatchObject({ threadId: root?.id })
    expect(refusal(await make('x', { threadId: 99999 }))).toMatchObject({ reason: 'not-found' })
  })

  test('is refused in a chat that listens as someone else, in a room that is not a chat, and with no words or too many', async () => {
    expect(refusal(await s.claude.makeChatDraft({ conversationId: anaConv, text: 'hi' }))).toMatchObject({ reason: 'not-found' })
    expect(refusal(await make('   '))).toMatchObject({ reason: 'bad-request' })
    expect(refusal(await make('x'.repeat(4001)))).toMatchObject({ reason: 'bad-request' })
    expect(rows(`SELECT * FROM chat_drafts`)).toEqual([])
  })

  test('is limited to ten waiting in one conversation', async () => {
    for (let i = 0; i < 10; i++) ok(await make(`draft ${i}`))
    expect(refusal(await make('one more'))).toMatchObject({ reason: 'conflict' })
  })

  test('is changed and discarded by Claude only when Claude made it, at the revision it read', async () => {
    const made = ok(await make('first'))
    expect(ok(await s.claude.changeChatDraft({ draftId: made.id, revision: 1, text: 'second' }))).toMatchObject({ text: 'second', revision: 2, changedBy: 'claude' })
    expect(refusal(await s.claude.changeChatDraft({ draftId: made.id, revision: 1, text: 'stale' }))).toMatchObject({ reason: 'conflict' })
    // The owner types one of their own (a draft the person made): Claude may not change or discard it.
    const owners = rows<{ id: number }>(`INSERT INTO chat_drafts (conv_id, thread_id, text, revision, made_by, changed_by, created_at, changed_at) SELECT ?, NULL, 'mine', 1, id, id, ?, ? FROM people WHERE email = ? RETURNING id`, conv, s.h.clock.now, s.h.clock.now, OWNER)[0]?.id as number
    expect(refusal(await s.claude.changeChatDraft({ draftId: owners, revision: 1, text: 'no' }))).toMatchObject({ reason: 'not-admitted' })
    expect(refusal(await s.claude.discardChatDraft(owners))).toMatchObject({ reason: 'not-admitted' })
    expect(ok(await s.claude.discardChatDraft(made.id))).toEqual({ conversationId: conv, draftId: made.id })
    expect(rows(`SELECT id FROM chat_drafts`)).toEqual([{ id: owners }])
  })

  test('a change by the person is read back as theirs, and Claude changing on a revision it did not read is a conflict', async () => {
    const made = ok(await make('first'))
    ok(await s.meet.changeChatDraft(await s.as(OWNER), { draftId: made.id, revision: 1, text: 'edited by the owner' }))
    expect(ok(await s.meet.chatDrafts(await s.as(OWNER), conv))[0]).toMatchObject({ madeBy: 'claude', changedBy: 'you', revision: 2 })
    expect(refusal(await s.claude.changeChatDraft({ draftId: made.id, revision: 1, text: 'over it' }))).toMatchObject({ reason: 'conflict' })
  })

  test('the core refuses anyone but the owner, whoever asks it', async () => {
    const ws = s.h.deps.workspace()
    const ana = { via: 'access', email: ANA } as const
    await expect(Promise.resolve().then(() => ws.spaceClaudeDraftMake(ana, conv, null, 'hi', s.h.clock.now))).rejects.toMatchObject({ status: 403 })
    const made = ok(await make())
    await expect(Promise.resolve().then(() => ws.spaceClaudeDraftSend(ana, made.id, 1, SAID(), s.h.clock.now))).rejects.toMatchObject({ status: 403 })
    expect(rows(`SELECT * FROM chat_sends`)).toEqual([])
  })
})

describe('a send Claude makes on the owner’s instruction', () => {
  const draft = async (text = 'on my way', over: Record<string, unknown> = {}) => ok(await s.claude.makeChatDraft({ conversationId: conv, text, ...over } as never))
  const send = (id: number, revision = 1, instructedAt = SAID()) => s.claude.sendChatDraft({ draftId: id, revision, instructedAt })

  test('is the person’s own send: the same claim, a line the owner sees as sending, offered to the bridge once, with the draft gone and the audit marked as instructed', async () => {
    const d = await draft()
    const posted = ok(await send(d.id)) as MeetPosted
    expect(posted.message).toMatchObject({ text: 'on my way', mine: true, send: 'sending' })
    const sends = rows<{ pressed_by: string; offered_at: number | null }>(`SELECT * FROM chat_sends`)
    expect(sends).toHaveLength(1)
    expect(sends[0]?.offered_at).toBeNull()
    expect(rows(`SELECT * FROM chat_drafts`)).toEqual([])
    const owner = rows<{ id: string }>(`SELECT id FROM people WHERE email = ?`, OWNER)[0]?.id
    expect(sends[0]?.pressed_by).toBe(owner)
    expect(audit()).toEqual(expect.arrayContaining([{ actor: 'claude', action: 'send', detail: `instructed by ${owner}` }, { actor: 'claude', action: 'draft.send', detail: `instructed by ${owner}` }]))
    expect(JSON.stringify(audit())).not.toContain('on my way')
    // The bridge is offered it once, through the work request, as any send.
    expect(s.work().body.owed).toHaveLength(1)
    expect(s.work().body.owed).toHaveLength(0)
  })

  test('goes once: a second send of the same draft finds no draft and sends nothing', async () => {
    const d = await draft()
    ok(await send(d.id))
    expect(refusal(await send(d.id))).toMatchObject({ reason: 'not-found' })
    expect(rows(`SELECT * FROM chat_sends`)).toHaveLength(1)
  })

  test('goes into the thread the draft answers', async () => {
    const root = ok(await s.claude.history(conv)).messages[0]
    const d = await draft('a thread answer', { threadId: root?.id })
    ok(await send(d.id))
    expect(s.work().body.owed[0]).toMatchObject({ text: 'a thread answer', threadOf: 'root1' })
  })

  test('is refused by the same gates as the person’s press, and the draft stays: paused, sends off, room left', async () => {
    const d = await draft()
    s.chats.pauseBy(OWNER, CHAT, true, s.h.clock.now)
    expect(refusal(await send(d.id))).toMatchObject({ reason: 'conflict' })
    s.chats.pauseBy(OWNER, CHAT, false, s.h.clock.now)
    s.h.clock.now += SENDS_FRESH_MS + MIN
    expect(refusal(await send(d.id))).toMatchObject({ reason: 'conflict' })
    expect(rows(`SELECT * FROM chat_drafts`)).toHaveLength(1)
    expect(rows(`SELECT * FROM chat_sends`)).toEqual([])
    expect(audit().filter((a) => a.action === 'send')).toEqual([])
  })

  test('names the revision it read: a draft changed since is refused, and so is a draft the owner changed after the instruction', async () => {
    const d = await draft('first')
    expect(refusal(await send(d.id, 5))).toMatchObject({ reason: 'conflict' })
    // The owner edits at a time after they said it: not their words.
    s.h.clock.now += 2 * MIN
    ok(await s.meet.changeChatDraft(await s.as(OWNER), { draftId: d.id, revision: 1, text: 'the owner’s edit' }))
    const voided = refusal(await send(d.id, 2, s.h.clock.now - MIN))
    expect(voided).toMatchObject({ reason: 'conflict' })
    expect(voided.message).toContain('after they gave the instruction')
    expect(rows(`SELECT * FROM chat_sends`)).toEqual([])
    // An instruction given after the owner's edit covers the edit as it stands.
    ok(await send(d.id, 2, s.h.clock.now))
    expect(rows(`SELECT text FROM chat_sends`)).toEqual([{ text: 'the owner’s edit' }])
  })

  test('is refused for a draft the owner typed, and for a draft in a chat that listens as someone else', async () => {
    const owners = rows<{ id: number }>(`INSERT INTO chat_drafts (conv_id, thread_id, text, revision, made_by, changed_by, created_at, changed_at) SELECT ?, NULL, 'mine', 1, id, id, ?, ? FROM people WHERE email = ? RETURNING id`, conv, s.h.clock.now, s.h.clock.now, OWNER)[0]?.id as number
    expect(refusal(await send(owners))).toMatchObject({ reason: 'not-admitted' })
    const anas = rows<{ id: number }>(`INSERT INTO chat_drafts (conv_id, thread_id, text, revision, made_by, changed_by, created_at, changed_at) VALUES (?, NULL, 'hers', 1, 'claude', 'claude', ?, ?) RETURNING id`, anaConv, s.h.clock.now, s.h.clock.now)[0]?.id as number
    expect(refusal(await send(anas))).toMatchObject({ reason: 'not-found' })
    expect(rows(`SELECT * FROM chat_sends`)).toEqual([])
  })

  test('ends as any send does: the bridge’s answer settles it and the line is the service’s', async () => {
    const d = await draft()
    ok(await send(d.id))
    const owed = s.work().body.owed[0]
    const answered = s.door('outcomes', { account: { id: 'A1' }, outcomes: [{ kind: 'send', id: owed.id, key: owed.key, ok: true, messageId: 'svc1', at: new Date(s.h.clock.now).toISOString() }] })
    expect(answered.body).toEqual({ settled: 1, unknown: 0 })
    expect(rows(`SELECT outcome FROM chat_sends`)).toEqual([{ outcome: 'sent' }])
  })
})

describe('the reads door’s sent log, for connected chats', () => {
  const sendOne = async (text: string, how: 'sent' | 'did-not' | 'waiting' = 'sent') => {
    const d = ok(await s.claude.makeChatDraft({ conversationId: conv, text }))
    ok(await s.claude.sendChatDraft({ draftId: d.id, revision: 1, instructedAt: SAID() }))
    if (how === 'waiting') return
    const owed = s.work().body.owed[0]
    if (how === 'sent') s.door('outcomes', { account: { id: 'A1' }, outcomes: [{ kind: 'send', id: owed.id, key: owed.key, ok: true, messageId: `svc-${text.replace(/\W/g, '')}`, at: new Date(s.h.clock.now).toISOString() }] })
    else s.door('outcomes', { account: { id: 'A1' }, outcomes: [{ kind: 'send', id: owed.id, key: owed.key, ok: false, code: 'refused' }] })
  }

  test('holds a send the service has taken, as one row of ids and times: no words, no person, no conversation', async () => {
    await sendOne('first words')
    s.h.clock.now += MIN
    await sendOne('second words')
    const page = ok(await s.sentLog({ since: null, limit: 100 }))
    expect(page.more).toBe(false)
    expect(page.sends).toHaveLength(2)
    expect(page.sends[0]).toMatchObject({ channel: 'chat', scheduled: false, firstInChat: null })
    expect(page.sends[0]?.id).toBeGreaterThanOrEqual(MEET_SENT_LOG_ID_BASE)
    expect(Object.keys(page.sends[0] ?? {}).sort()).toEqual(['at', 'channel', 'firstInChat', 'id', 'scheduled'])
    expect(JSON.stringify(page)).not.toMatch(/words|harbor|Tessa|tessa/i)
    expect(new Date(page.sends[1]?.at ?? '').getTime() - new Date(page.sends[0]?.at ?? '').getTime()).toBe(MIN)
  })

  test('leaves out a send that is waiting, one that did not go, and a message nobody sent from here', async () => {
    await sendOne('did not go', 'did-not')
    s.h.clock.now += MIN
    await sendOne('waiting', 'waiting')
    expect(ok(await s.sentLog({ since: null, limit: 100 })).sends).toEqual([])
  })

  test('pages by time, inclusive, and says there is more', async () => {
    for (const t of ['a', 'b', 'c']) {
      await sendOne(`send ${t}`)
      s.h.clock.now += MIN
    }
    const first = ok(await s.sentLog({ since: null, limit: 2 }))
    expect(first.sends).toHaveLength(2)
    expect(first.more).toBe(true)
    const rest = ok(await s.sentLog({ since: first.sends[1]?.at ?? null, limit: 2 }))
    expect(rest.sends.map((x) => x.id)).toEqual([first.sends[1]?.id, ...rest.sends.slice(1).map((x) => x.id)])
    expect(rest.sends).toHaveLength(2)
    expect(rest.more).toBe(false)
  })
})
