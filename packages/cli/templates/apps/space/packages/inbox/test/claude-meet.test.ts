import { describe, expect, test } from 'bun:test'
import {
  answered,
  failed,
  type MeetChatDraft,
  type MeetForClaude,
  type MeetHistory,
  type MeetMessage,
  type MeetOverview,
  refused,
} from '@space/workspace'
import { type CliIo, runCli } from '../scripts/cli'
import { OUTCOME_UNKNOWN_CHAT } from '../src/claude-meet'
import type { ChatSend } from '../src/types'
import { bundledInstall } from '../src/workspace'
import { AGENT, AGENT_ID, harness, OWNER } from '../test-support/harness'
import { ownerRequest } from '../test-support/owner-requests'
import { CLIENT_ID, CLIENT_SECRET, throughSpace } from '../test-support/space-door'

/**
 * Claude and the chats in Meet (the space's ADR 0027), through the inbox's router over the real store and a stand-in for meet's face for Claude's door (which is proven in packages/meet/test/chat-claude.test.ts over the real core).
 * The point of this file is the RULE for a send: refused without the owner's instruction and while the owner's switch is off (which is how it ships), and meet is not asked at all; an accepted one is recorded with its instruction
 * BEFORE meet is asked and again with what came of it. The reads and the draft routes carry no rule of their own and pass what meet answers, in Claude's shapes.
 */

type H = ReturnType<typeof harness>

const AGENT_ACTOR = `agent:${AGENT_ID}`
/** What the owner said, as Claude records it: before the harness clock (2026-10-20T12:00Z), inside the five minutes of skew a time may be ahead. */
const SAID = { text: 'tell her you are coming', where: 'session main', at: '2026-10-20T11:59:00Z' }
const ms = (iso: string) => Date.parse(iso)

const message = (over: Partial<MeetMessage> = {}): MeetMessage => ({
  id: 7,
  conversationId: 3,
  authorId: 'p1',
  authorName: 'Tessa',
  text: 'on my way',
  at: ms('2026-10-20T11:59:30Z'),
  editedAt: null,
  mine: true,
  send: 'sending',
  ...over,
})

const draft = (over: Partial<MeetChatDraft> = {}): MeetChatDraft => ({
  id: 5,
  conversationId: 3,
  threadId: null,
  text: 'on my way',
  revision: 1,
  madeBy: 'claude',
  changedBy: 'claude',
  at: ms('2026-10-20T11:58:00Z'),
  changedAt: ms('2026-10-20T11:58:00Z'),
  ...over,
})

const overview = (): MeetOverview => ({
  me: { id: 'p1', name: 'Tessa', kind: 'teammate', address: 'tessa@northfield.example' },
  direct: [],
  channels: [],
  connected: [
    {
      conversationId: 3,
      chat: { id: 'harbor-chat', name: 'Harbor Chat' },
      roomKind: 'channel',
      name: 'general',
      privacy: 'open',
      memberCount: 2,
      createdAt: 1,
      link: null,
      left: false,
      newest: {
        messageId: 9,
        at: ms('2026-10-20T11:00:00Z'),
        text: 'hello',
        authorId: 'u9',
        authorName: 'Rosa',
        mine: false,
      },
      unread: 2,
      send: { you: true, on: true, who: 'Tessa' },
    },
  ],
})

/** A stand-in for meet's face that records what it was asked, and answers what a test says (once) or the usual. */
function meet() {
  const calls: { method: string; args: unknown[] }[] = []
  const next: { reply: unknown } = { reply: undefined }
  const ask = <T>(method: string, args: unknown[], fallback: T) => {
    calls.push({ method, args })
    const r = next.reply
    next.reply = undefined
    if (r instanceof Error) throw r
    return (r ?? answered(fallback)) as never
  }
  const history: MeetHistory = {
    messages: [message({ send: undefined, mine: false, authorName: 'Rosa', text: 'hello there' })],
    more: false,
  }
  const face: MeetForClaude = {
    conversations: async (...a) => ask('conversations', a, overview()),
    history: async (...a) => ask('history', a, history),
    thread: async (...a) => ask('thread', a, history),
    search: async (...a) => ask('search', a, { hits: history.messages, more: false, indexing: false }),
    chatDrafts: async (...a) => ask('chatDrafts', a, [draft()]),
    makeChatDraft: async (...a) => ask('makeChatDraft', a, draft()),
    changeChatDraft: async (...a) => ask('changeChatDraft', a, draft({ revision: 2, text: 'changed' })),
    discardChatDraft: async (...a) => ask('discardChatDraft', a, { conversationId: 3, draftId: 5 }),
    sendChatDraft: async (...a) => ask('sendChatDraft', a, { conversationId: 3, message: message() }),
    changes: async (...a) => ask('changes', a, { number: 9, more: false, reset: false, items: [], chats: [] }),
  }
  return { face, calls, next }
}

function world() {
  const m = meet()
  const h = harness({ meet: () => m.face })
  return { h, ...m }
}

async function allow(h: H, enabled = true) {
  const res = await ownerRequest(h, 'PUT', '/api/settings/claude-sending', { enabled })
  expect(res.status, JSON.stringify(res.json)).toBe(200)
}

const post = (h: H, path: string, body: Record<string, unknown>) => h.request(AGENT, 'POST', path, body)
const get = (h: H, path: string) => h.request(AGENT, 'GET', path)
const audit = async (h: H) =>
  (await h.request(AGENT, 'GET', '/api/audit')).json as { action: string; actor: string; subject: string; after: any }[]
/** The audit lists newest first; a test reads it oldest first. */
const chatAudit = async (h: H) => (await audit(h)).filter((a) => a.action.startsWith('chat.send')).reverse()
const sends = async (h: H) => (await get(h, '/api/meet/sends')).json as ChatSend[]

describe('what changed, for the watch', () => {
  test('is Meet’s answer in ids, kinds and ISO times, asked from the number given, and a number that is not one is refused before Meet is asked', async () => {
    const { h, calls, next } = world()
    next.reply = answered({
      number: 12,
      more: false,
      reset: false,
      items: [
        {
          n: 11,
          kind: 'mention',
          conversationId: 3,
          messageId: 40,
          at: Date.parse('2026-12-05T10:00:00.000Z'),
          mention: true,
          thread: 9,
          source: 'harbor-chat',
          roomKind: 'group',
        },
      ],
      chats: [{ chat: 'harbor-chat', state: 'paused', since: Date.parse('2026-12-05T09:00:00.000Z') }],
    })
    const res = await get(h, '/api/meet/changes?since=9')
    expect(res.status).toBe(200)
    expect(res.json).toEqual({
      number: 12,
      more: false,
      reset: false,
      items: [
        {
          n: 11,
          kind: 'mention',
          room: 3,
          source: 'harbor-chat',
          room_kind: 'group',
          message: 40,
          at: '2026-12-05T10:00:00.000Z',
          mention: true,
          thread: 9,
        },
      ],
      chats: [{ chat: 'harbor-chat', state: 'paused', since: '2026-12-05T09:00:00.000Z' }],
    })
    expect(calls.at(-1)).toEqual({ method: 'changes', args: [9] })
    expect((await get(h, '/api/meet/changes')).status).toBe(200)
    expect(calls.at(-1)).toEqual({ method: 'changes', args: [null] })
    const before = calls.length
    expect((await get(h, '/api/meet/changes?since=x')).status).toBe(422)
    expect(calls).toHaveLength(before)
  })

  test('needs no switch and no instruction, and asks Meet to mark nothing', async () => {
    const { h } = world()
    expect((await get(h, '/api/meet/changes')).status).toBe(200)
  })
})

describe('the reads: the owner’s conversations, in Claude’s shapes', () => {
  test('the conversations come with ISO times on the company’s clock and nothing of the phone or the calls', async () => {
    const { h, calls } = world()
    const res = await get(h, '/api/meet/conversations')
    expect(res.status, JSON.stringify(res.json)).toBe(200)
    expect(res.json.connected[0]).toMatchObject({
      conversationId: 3,
      name: 'general',
      unread: 2,
      send: { you: true, on: true },
    })
    expect(res.json.connected[0].newest.at).toMatch(/^2026-10-20T04:00:00-07:00$/)
    expect(res.json).not.toHaveProperty('phone')
    expect(calls.map((c) => c.method)).toEqual(['conversations'])
  })

  test('a page of messages, a thread and a search are handed on with their ids, and a bad id never reaches meet', async () => {
    const { h, calls } = world()
    expect((await get(h, '/api/meet/conversations/3/messages?before=40')).json.messages[0]).toMatchObject({
      id: 7,
      text: 'hello there',
      mine: false,
    })
    expect((await get(h, '/api/meet/conversations/3/threads/9')).status).toBe(200)
    // The newest id on the page is what a send's through names.
    expect((await get(h, '/api/meet/conversations/3/messages')).json.through).toBe(7)
    expect((await get(h, '/api/meet/conversations/3/threads/9')).json.through).toBe(7)
    expect(
      (await get(h, '/api/meet/search?words=on+my+way&conversation=3&chat=harbor-chat&before=5')).json,
    ).toMatchObject({ more: false, indexing: false })
    expect(calls.map((c) => [c.method, c.args])).toEqual([
      ['history', [3, 40]],
      ['thread', [3, 9]],
      ['history', [3, null]],
      ['thread', [3, 9]],
      ['search', [{ words: 'on my way', conversationId: 3, before: 5, chatId: 'harbor-chat' }]],
    ])
    for (const path of [
      '/api/meet/conversations/x/messages',
      '/api/meet/conversations/3/threads/..',
      '/api/meet/search?words=',
      '/api/meet/search?words=abc&conversation=z',
    ]) {
      expect([404, 422], path).toContain((await get(h, path)).status)
    }
    expect((await get(h, '/api/meet/conversations/3/messages?before=zz')).status).toBe(422)
    expect(calls).toHaveLength(5)
  })

  test('a room meet says is not the owner’s is a 404, and reading changes and records nothing', async () => {
    const { h, next } = world()
    next.reply = refused('not-found', 'There is no such conversation.')
    const res = await get(h, '/api/meet/conversations/99/messages')
    expect(res.status).toBe(404)
    expect(res.json.error).toContain('no such conversation')
    expect(await chatAudit(h)).toEqual([])
  })

  test('with chat not connected the routes say so', async () => {
    const h = harness({ meet: () => null })
    const res = await get(h, '/api/meet/conversations')
    expect(res.status).toBe(503)
    expect(res.json.error).toContain('not connected')
  })
})

describe('the drafts', () => {
  test('a draft is left with its words and thread, answers with the rev, who made it and when, and needs no instruction or switch (it sends nothing)', async () => {
    const { h, calls } = world()
    const res = await post(h, '/api/meet/conversations/3/drafts', { text: 'on my way', thread: 9 })
    expect(res.status, JSON.stringify(res.json)).toBe(201)
    expect(res.json).toMatchObject({ id: 5, rev: 1, madeBy: 'claude', changedBy: 'claude', threadId: null })
    expect(calls).toEqual([{ method: 'makeChatDraft', args: [{ conversationId: 3, threadId: 9, text: 'on my way' }] }])
    expect(await chatAudit(h)).toEqual([])
  })

  test('a draft carries text and thread and nothing else; an instruction on it is refused, because a draft sends nothing', async () => {
    const { h, calls } = world()
    expect((await post(h, '/api/meet/conversations/3/drafts', { text: 'x', instruction: SAID })).status).toBe(422)
    expect((await post(h, '/api/meet/conversations/3/drafts', { text: 'x', to: 'someone' })).status).toBe(422)
    expect((await post(h, '/api/meet/conversations/3/drafts', { text: 'x', thread: 'nine' })).status).toBe(422)
    expect((await post(h, '/api/meet/conversations/3/drafts', {})).status).toBe(422)
    expect(calls).toEqual([])
  })

  test('a change names the rev read; a discard names the draft; both are handed on', async () => {
    const { h, calls } = world()
    expect((await post(h, '/api/meet/drafts/5/change', { text: 'changed' })).status).toBe(422)
    const changed = await post(h, '/api/meet/drafts/5/change', { rev: 1, text: 'changed' })
    expect(changed.json).toMatchObject({ rev: 2, text: 'changed' })
    expect((await post(h, '/api/meet/drafts/5/discard', {})).json).toMatchObject({ discarded: true, draftId: 5 })
    expect(calls.map((c) => [c.method, c.args])).toEqual([
      ['changeChatDraft', [{ draftId: 5, revision: 1, text: 'changed' }]],
      ['discardChatDraft', [5]],
    ])
  })

  test('the drafts of a conversation are read as the owner would see them', async () => {
    const { h } = world()
    expect((await get(h, '/api/meet/conversations/3/drafts')).json.drafts[0]).toMatchObject({
      id: 5,
      rev: 1,
      madeBy: 'claude',
    })
  })
})

describe('the rule: the owner’s instruction and the owner’s switch, for a send', () => {
  test('a send is refused while the switch is off (how it ships), and meet is not asked', async () => {
    const { h, calls } = world()
    const res = await post(h, '/api/meet/drafts/5/send', { rev: 1, through: 40, instruction: SAID })
    expect(res.status).toBe(403)
    expect(res.json.error).toContain('switched off')
    expect(res.json.error).toContain('nothing was sent')
    expect(calls).toEqual([])
    expect(await chatAudit(h)).toEqual([])
  })

  test('with the switch on, a send with no instruction, or one with no words, is refused, and meet is not asked', async () => {
    const { h, calls } = world()
    await allow(h)
    for (const instruction of [
      undefined,
      null,
      'send it',
      [],
      {},
      { text: '', where: 'session main', at: SAID.at },
      { text: '  ', where: 'x', at: SAID.at },
    ]) {
      const res = await post(h, '/api/meet/drafts/5/send', {
        rev: 1,
        through: 40,
        ...(instruction !== undefined && { instruction }),
      })
      expect(res.status, JSON.stringify(instruction)).toBe(403)
      expect(res.json.error).toContain('carries no instruction')
    }
    expect(calls).toEqual([])
    expect(await chatAudit(h)).toEqual([])
  })

  test('an instruction is the owner’s words, where and when, and the place is never the inbox: each gap is refused', async () => {
    const { h, calls } = world()
    await allow(h)
    const refusals: [string, Record<string, unknown>, number][] = [
      ['no place', { ...SAID, where: '' }, 422],
      ['the inbox as the place', { ...SAID, where: 'the inbox' }, 403],
      ['no time', { ...SAID, at: '' }, 422],
      ['a time in the future', { ...SAID, at: '2027-01-01T00:00:00Z' }, 422],
      ['a transcript, not the words', { ...SAID, text: 'x'.repeat(2001) }, 422],
    ]
    for (const [what, instruction, status] of refusals) {
      expect((await post(h, '/api/meet/drafts/5/send', { rev: 1, through: 40, instruction })).status, what).toBe(status)
    }
    expect(calls).toEqual([])
  })

  test('a send names the rev and carries no text of its own', async () => {
    const { h, calls } = world()
    await allow(h)
    expect((await post(h, '/api/meet/drafts/5/send', { instruction: SAID })).status).toBe(422)
    const extra = await post(h, '/api/meet/drafts/5/send', { rev: 1, text: 'my own words', instruction: SAID })
    expect(extra.status).toBe(422)
    expect(extra.json.error).toContain('never text')
    expect(calls).toEqual([])
  })

  test('the owner turning the switch off stops the next one; only the owner flips it', async () => {
    const { h, calls } = world()
    await allow(h)
    expect((await post(h, '/api/meet/drafts/5/send', { rev: 1, through: 40, instruction: SAID })).status).toBe(201)
    await allow(h, false)
    expect((await post(h, '/api/meet/drafts/5/send', { rev: 1, through: 40, instruction: SAID })).status).toBe(403)
    expect(calls.map((c) => c.method)).toEqual(['sendChatDraft'])
    expect((await h.request(AGENT, 'PUT', '/api/settings/claude-sending', { enabled: true })).status).toBe(404)
  })

  test('the store itself refuses anyone but Claude’s actor, so no other route could record one', async () => {
    const { h } = world()
    await allow(h)
    const call = h.store.call as unknown as (m: string, ...a: unknown[]) => Promise<{ ok: boolean; status?: number }>
    expect(await call('beginChatSend', SAID, '5', {}, h.owner.email)).toMatchObject({ ok: false, status: 403 })
    expect(await call('beginChatSend', SAID, '5', {}, 'dana@northfield.example')).toMatchObject({
      ok: false,
      status: 403,
    })
    expect(await call('noteChatSend', 1, { state: 'done', result: {} }, h.owner.email)).toMatchObject({
      ok: false,
      status: 403,
    })
    expect(await chatAudit(h)).toEqual([])
  })
})

describe('an accepted send', () => {
  test('is recorded with the instruction BEFORE meet is asked, is handed the draft, its rev and the moment the owner said it, and answers with the line as sending', async () => {
    let recordedBefore: unknown[] = []
    const m = meet()
    const w = harness({
      meet: () => ({
        ...m.face,
        sendChatDraft: async (s) => {
          // Meet is asked only once the audit already holds the request and the instruction.
          recordedBefore = (await audit(w)).filter((a) => a.action === 'chat.send')
          return m.face.sendChatDraft(s)
        },
      }),
    })
    await allow(w)
    const res = await post(w, '/api/meet/drafts/5/send', { rev: 1, through: 40, instruction: SAID })
    expect(res.status, JSON.stringify(res.json)).toBe(201)
    expect(res.json.message).toMatchObject({ id: 7, text: 'on my way', mine: true, send: 'sending' })
    expect(res.json.note).toContain('Do not send it again')
    expect(recordedBefore).toEqual([
      expect.objectContaining({
        actor: AGENT_ACTOR,
        subject: 'chat:5',
        after: {
          instruction: { ...SAID, at: '2026-10-20T11:59:00.000Z' },
          request: { draftId: 5, rev: 1, through: 40 },
        },
      }),
    ])
    expect(m.calls).toEqual([
      { method: 'sendChatDraft', args: [{ draftId: 5, revision: 1, through: 40, instructedAt: ms(SAID.at) }] },
    ])
    const entries = await chatAudit(w)
    expect(entries.map((a) => a.action)).toEqual(['chat.send', 'chat.send-done'])
    expect(JSON.stringify(entries)).not.toContain('on my way')
    const listed = await sends(w)
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({
      subject: '5',
      instruction: { ...SAID, at: '2026-10-20T11:59:00.000Z' },
      request: { draftId: 5, rev: 1, through: 40 },
      outcome: { state: 'done' },
    })
  })

  test('meet’s refusal (not the owner’s chat, paused, a draft changed) is told with its status, nothing was sent, and the request stays on record as refused', async () => {
    const { h, next } = world()
    await allow(h)
    next.reply = refused('conflict', 'Harbor Chat is paused: nothing goes in or out until it is turned back on.')
    const res = await post(h, '/api/meet/drafts/5/send', { rev: 1, through: 40, instruction: SAID })
    expect(res.status).toBe(409)
    expect(res.json.error).toContain('paused')
    expect((await chatAudit(h)).map((a) => a.action)).toEqual(['chat.send', 'chat.send-refused'])
    expect((await sends(h))[0]?.outcome).toMatchObject({ state: 'refused' })
  })

  test('a fault that may have come after the send is an outcome nobody knows, told as such and recorded as unknown', async () => {
    const { h, next } = world()
    await allow(h)
    next.reply = new Error('the hop to the workspace failed')
    const res = await post(h, '/api/meet/drafts/5/send', { rev: 1, through: 40, instruction: SAID })
    expect(res.status).toBe(502)
    expect(res.json.error).toBe(OUTCOME_UNKNOWN_CHAT)
    expect((await chatAudit(h)).map((a) => a.action)).toEqual(['chat.send', 'chat.send-unknown'])
    const broken = world()
    await allow(broken.h)
    broken.next.reply = failed('Chat could not answer.')
    expect((await post(broken.h, '/api/meet/drafts/5/send', { rev: 1, through: 40, instruction: SAID })).status).toBe(
      502,
    )
    expect((await sends(broken.h))[0]?.outcome).toMatchObject({ state: 'unknown' })
  })

  test('chat not connected is a 503 before anything is recorded', async () => {
    const h = harness({ meet: () => null })
    await allow(h)
    expect((await post(h, '/api/meet/drafts/5/send', { rev: 1, through: 40, instruction: SAID })).status).toBe(503)
    expect(await chatAudit(h)).toEqual([])
  })
})

describe('the script', () => {
  const DOOR_URL = bundledInstall.agentDoor()?.url ?? 'no door'

  function script(h: H, files: Record<string, string> = {}) {
    const door = throughSpace(h)
    const requests: { method: string; url: string; body: string }[] = []
    const io: CliIo = {
      env: { INBOX_URL: DOOR_URL, INBOX_ACCESS_CLIENT_ID: CLIENT_ID, INBOX_ACCESS_CLIENT_SECRET: CLIENT_SECRET },
      sopsKey: () => {
        throw new Error('sops must not be called when the env is set')
      },
      readInput: async (spec) => (spec.startsWith('@') ? (files[spec.slice(1)] ?? '') : spec),
      fetch: (url, init) => {
        requests.push({ method: init.method ?? 'GET', url, body: String(init.body ?? '') })
        return door.fetch(url, init)
      },
    }
    return { run: (...argv: string[]) => runCli(argv, io), requests }
  }

  test('every command asks the path under the door that it should, and answers the router’s own words', async () => {
    const { h } = world()
    await allow(h)
    const { run, requests } = script(h)
    expect(JSON.parse((await run('meet', 'conversations')).output).connected[0].conversationId).toBe(3)
    await run('meet', 'messages', '3', '40')
    await run('meet', 'thread', '3', '9')
    await run('meet', 'search', 'on my way', '3')
    await run('meet', 'drafts', '3')
    const made = await run('meet', 'draft', '3', JSON.stringify({ text: 'on my way' }))
    expect(made.exitCode, made.output).toBe(0)
    await run('meet', 'edit', '5', JSON.stringify({ rev: 1, text: 'changed' }))
    const sent = await run('meet', 'send', '5', JSON.stringify({ rev: 1, through: 40, instruction: SAID }))
    expect(sent.exitCode, sent.output).toBe(0)
    expect(JSON.parse(sent.output).message.send).toBe('sending')
    await run('meet', 'discard', '5')
    expect(JSON.parse((await run('meet', 'sends')).output)).toHaveLength(1)
    await run('meet', 'changes')
    await run('meet', 'changes', '9')
    expect(requests.map((r) => `${r.method} ${r.url.replace(DOOR_URL, '')}`)).toEqual([
      'GET /api/meet/conversations',
      'GET /api/meet/conversations/3/messages?before=40',
      'GET /api/meet/conversations/3/threads/9',
      'GET /api/meet/search?words=on%20my%20way&conversation=3',
      'GET /api/meet/conversations/3/drafts',
      'POST /api/meet/conversations/3/drafts',
      'POST /api/meet/drafts/5/change',
      'POST /api/meet/drafts/5/send',
      'POST /api/meet/drafts/5/discard',
      'GET /api/meet/sends',
      'GET /api/meet/changes',
      'GET /api/meet/changes?since=9',
    ])
  })

  test('a send names how far Claude read: without a through, or with one that is no message id, it is a 422 before the instruction is recorded or meet is asked', async () => {
    const { h, calls } = world()
    await allow(h)
    for (const through of [undefined, 0, -1, 'x', 1.5, null]) {
      const res = await post(h, '/api/meet/drafts/5/send', {
        rev: 1,
        ...(through !== undefined && { through }),
        instruction: SAID,
      })
      expect(res.status, String(through)).toBe(422)
      expect(JSON.stringify(res.json)).toContain('through')
    }
    expect(calls.filter((c) => c.method === 'sendChatDraft')).toEqual([])
    expect(await chatAudit(h)).toEqual([])
    expect(await sends(h)).toEqual([])
  })

  test('a send with no instruction, or with text of its own, or an id that is not a number, makes no request at all', async () => {
    const { h } = world()
    await allow(h)
    const { run, requests } = script(h)
    expect((await run('meet', 'send', '5', JSON.stringify({ rev: 1 }))).exitCode).toBe(1)
    expect((await run('meet', 'send', '5', JSON.stringify({ rev: 1, instruction: SAID }))).output).toContain('through')
    expect(
      (await run('meet', 'send', '5', JSON.stringify({ rev: 1, text: 'mine', instruction: SAID }))).output,
    ).toContain('never text')
    expect((await run('meet', 'send', '5', JSON.stringify({ instruction: SAID }))).exitCode).toBe(1)
    expect(
      (await run('meet', 'send', '../5', JSON.stringify({ rev: 1, through: 40, instruction: SAID }))).exitCode,
    ).toBe(1)
    expect((await run('meet', 'messages', 'x')).exitCode).toBe(1)
    expect((await run('meet', 'bogus')).exitCode).toBe(1)
    expect(requests).toEqual([])
  })
})

test('the owner is not the agent: the owner’s request to Claude’s routes finds nothing', async () => {
  const { h } = world()
  expect((await h.request(OWNER, 'GET', '/api/meet/conversations')).status).toBeGreaterThanOrEqual(401)
})
