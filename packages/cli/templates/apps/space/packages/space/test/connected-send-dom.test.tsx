// Writing in a room of an outside chat, as a browser runs it in a stand-in DOM over the Worker's own functions and a stand-in meet: the box and the line "Sent as you", a send shown at once as Sending and then as
// the service's own line, "Did not send" with Send again (a NEW send that replaces the line) and Discard, "Check <service>" with It went and It did not (never sent again by itself), Reply on the service's lines, the
// words for a teammate and for a chat whose bridge makes no sends, and the drafts above the box with Send, Change and Discard. The DOM is registered for this file only.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { MeetConnectedConversation, MeetSendFacts } from '@space/workspace'
import { type StandInChatMessage } from '../src/stand-ins'
import { chatWorker, mount, realFetch, ME } from './threads-support'
import { ago } from './world'

beforeAll(() => {
  GlobalRegistrator.register()
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
  globalThis.fetch = realFetch
})

const harbor = { id: 'harbor-chat', name: 'Harbor Chat' }
const YOU: MeetSendFacts = { you: true, on: true, who: 'Tessa' }
const room = (conversationId: number, roomKind: 'channel' | 'direct' | 'group', name: string, send: MeetSendFacts | undefined): MeetConnectedConversation => ({
  conversationId,
  chat: harbor,
  roomKind,
  name,
  privacy: 'private',
  memberCount: 2,
  createdAt: ago(600),
  link: `https://chat.example/rooms/${conversationId}`,
  left: false,
  newest: { messageId: conversationId * 10, at: ago(9), text: 'x', authorId: 'chat:harbor-chat', authorName: 'Rosa', mine: false },
  unread: 0,
  ...(send === undefined ? {} : { send }),
})
const outside = (id: number, who: string, text: string, over: Partial<StandInChatMessage> = {}): StandInChatMessage => ({ id, at: ago(30 - id), authorId: 'chat:harbor-chat', authorName: who, text, mine: false, from: { kind: 'person', external: true }, readOnly: true, ...over })
const history = (): Record<number, StandInChatMessage[]> => ({
  41: [outside(1, 'Marta Ilves', 'Which berths are taken?'), outside(2, 'Harbor Bot', 'Berth 1 is taken.', { from: { kind: 'bot', external: true } })],
  42: [outside(5, 'Rosa Alvarez', 'Hi')],
  43: [outside(6, 'Harbor Bot', 'Winter timetable.', { from: { kind: 'bot', external: true } })],
  44: [outside(7, 'Pat Okoye', 'See you at the gate.')],
})

async function pane(key: string) {
  const w = chatWorker({
    history: history(),
    connected: [room(41, 'channel', 'dock', YOU), room(42, 'direct', 'Rosa Alvarez', YOU), room(43, 'channel', 'announcements', { you: false, on: true, who: 'Tessa' }), room(44, 'group', 'Gate crew', { you: true, on: false, who: 'Tessa' })],
  })
  const { ConversationPane } = await import('../src/client/Conversation')
  const props = (refreshes: number) => ({ me: ME, scope: 'chat' as const, convKey: key, fromClosed: false, refreshes, onChanged: () => undefined, go: () => undefined })
  const m = await mount((h) => h(ConversationPane, props(0)))
  let n = 0
  /** The conversation read again, as a live message or a refresh does. */
  const again = () => m.render((h) => h(ConversationPane, props(++n)), 300)
  return { ...w, m, again }
}

const sends = (w: Awaited<ReturnType<typeof pane>>) => w.calls.filter((c) => c.method === 'POST' && c.path === '/api/chat')
const stateOf = (w: Awaited<ReturnType<typeof pane>>) => w.m.all('send-state').map((e) => e.getAttribute('data-state'))

describe('the box', () => {
  test('the person the chat listens as has a box, and it says the words go as them in the service', async () => {
    const w = await pane('chat:channel:41')
    expect(w.m.q('connected-band')).toBeNull()
    expect(document.querySelector('textarea')).not.toBeNull()
    expect(w.m.q('send-as-you')?.textContent).toBe('Sent as you in Harbor Chat')
    expect(w.m.q<HTMLTextAreaElement>('compose-text')?.getAttribute('placeholder')).toBe('Message #dock in Harbor Chat')
    await w.m.unmount()
  })

  test('a direct message is written to the other person by name', async () => {
    const w = await pane('chat:channel:42')
    expect(w.m.q<HTMLTextAreaElement>('compose-text')?.getAttribute('placeholder')).toBe('Message Rosa Alvarez in Harbor Chat')
    await w.m.unmount()
  })

  test('a teammate who joined an Open channel is told who can send there, and has no box', async () => {
    const w = await pane('chat:channel:43')
    expect(w.m.q('connected-band')?.textContent).toContain('Only Tessa can send here')
    expect(w.m.q('connected-band')?.getAttribute('data-who')).toBe('other')
    expect(document.querySelector('textarea')).toBeNull()
    expect(w.m.all('msg-reply')).toHaveLength(0)
    await w.m.unmount()
  })

  test('where the bridge makes no sends the room is read and opened at its service, as before', async () => {
    const w = await pane('chat:channel:44')
    expect(w.m.q('connected-band')?.textContent).toContain('You read it here; to write in it, open it there')
    expect(w.m.q('connected-band')?.getAttribute('data-who')).toBe('off')
    expect(document.querySelector('textarea')).toBeNull()
    await w.m.unmount()
  })
})

const lineOf = (w: Awaited<ReturnType<typeof pane>>, words: string) => w.m.all('entry').filter((e) => e.textContent?.includes(words))
const send = async (w: Awaited<ReturnType<typeof pane>>, words: string) => {
  await w.m.type(w.m.q('compose-text'), words)
  await w.m.submit(w.m.q('compose-text'))
}

describe('a send', () => {
  test('is drawn at once as Sending, once, with no Edit, Delete or Reply on it; the answer makes it the service’s own line, and there is one line', async () => {
    const w = await pane('chat:channel:41')
    await send(w, 'Berth 3 is mine')
    expect(sends(w)).toHaveLength(1)
    expect(sends(w)[0]?.body).toMatchObject({ conversationId: 41, text: 'Berth 3 is mine' })
    expect(stateOf(w)).toEqual(['sending'])
    expect(w.m.q('send-state')?.textContent).toBe('Sending')
    // The box does not say "Sent." of a send the service has not confirmed.
    expect(w.m.text()).not.toContain('Sent.')
    const mine = lineOf(w, 'Berth 3 is mine')
    expect(mine).toHaveLength(1)
    for (const t of ['msg-edit', 'msg-delete', 'msg-reply']) expect(mine[0]?.querySelector(`[data-testid="${t}"]`)).toBeNull()
    w.meet.answerSend(Number(mine[0]?.getAttribute('data-id')), 'went')
    await w.again()
    expect(stateOf(w)).toEqual([])
    expect(lineOf(w, 'Berth 3 is mine')).toHaveLength(1)
    await w.m.unmount()
  })

  test('that did not go says so in the service’s words of the space, and Send again is a NEW send that replaces the line; Discard asks first and drops it', async () => {
    const w = await pane('chat:channel:41')
    await send(w, 'Try me')
    const first = Number(lineOf(w, 'Try me')[0]?.getAttribute('data-id'))
    w.meet.answerSend(first, 'failed', 'The service did not take it.')
    await w.again()
    expect(stateOf(w)).toEqual(['failed'])
    expect(w.m.q('send-state')?.textContent).toContain('Did not send.')
    expect(w.m.q('send-state')?.textContent).toContain('The service did not take it.')
    const firstKey = (sends(w)[0]?.body as { key: string }).key
    await w.m.click(w.m.q('send-retry'), 300)
    expect(sends(w)).toHaveLength(2)
    const again = sends(w)[1]?.body as { key: string; retryOf: number; text: string }
    expect(again.retryOf).toBe(first)
    expect(again.text).toBe('Try me')
    expect(again.key).not.toBe(firstKey)
    // One line for it: the failed one is replaced, not left beside the new one.
    expect(lineOf(w, 'Try me')).toHaveLength(1)
    expect(stateOf(w)).toEqual(['sending'])
    await w.m.unmount()
  })

  test('a failed send is discarded after the question, and nothing goes', async () => {
    const w = await pane('chat:channel:41')
    await send(w, 'Never mind')
    w.meet.answerSend(Number(lineOf(w, 'Never mind')[0]?.getAttribute('data-id')), 'failed')
    await w.again()
    await w.m.click(w.m.q('send-discard'))
    expect(w.m.q('ask')?.textContent).toContain('It was never sent')
    await w.m.click(w.m.q('ask-yes'), 300)
    expect(lineOf(w, 'Never mind')).toHaveLength(0)
    expect(sends(w)).toHaveLength(1)
    await w.m.unmount()
  })

  test('with no answer says Check <service>; It went settles it as sent, It did not as failed, and nothing is sent again by either', async () => {
    const w = await pane('chat:channel:41')
    await send(w, 'Did it go')
    w.meet.answerSend(Number(lineOf(w, 'Did it go')[0]?.getAttribute('data-id')), 'check')
    await w.again()
    expect(stateOf(w)).toEqual(['check'])
    expect(w.m.q('send-state')?.textContent).toContain('Check Harbor Chat.')
    await w.m.click(w.m.q('send-did-not'), 300)
    expect(w.meet.sendAsked.settles).toEqual([{ messageId: expect.any(Number), went: false }])
    expect(stateOf(w)).toEqual(['failed'])
    expect(sends(w)).toHaveLength(1)
    await w.m.unmount()
  })

  test('It went leaves the line as the service’s own', async () => {
    const w = await pane('chat:channel:41')
    await send(w, 'It surely went')
    w.meet.answerSend(Number(lineOf(w, 'It surely went')[0]?.getAttribute('data-id')), 'check')
    await w.again()
    await w.m.click(w.m.q('send-went'), 300)
    expect(w.meet.sendAsked.settles.map((x) => x.went)).toEqual([true])
    expect(stateOf(w)).toEqual([])
    expect(lineOf(w, 'It surely went')).toHaveLength(1)
    expect(sends(w)).toHaveLength(1)
    await w.m.unmount()
  })
})

describe('a reply in a thread', () => {
  test('the person may Reply to the service’s own lines, which went with the line and not to the channel', async () => {
    const w = await pane('chat:channel:41')
    expect(w.m.all('msg-reply').length).toBeGreaterThan(0)
    await w.m.click(w.m.all('msg-reply')[0] ?? null)
    expect(w.m.q('reply-bar')?.textContent).toContain('Replying to')
    // A connected room has no "also send to the channel".
    expect(w.m.q('reply-also')).toBeNull()
    await send(w, 'In the thread')
    expect(sends(w)[0]?.body).toMatchObject({ conversationId: 41, text: 'In the thread', replyTo: 1 })
    expect(sends(w)[0]?.body).not.toHaveProperty('alsoInChannel')
    await w.m.unmount()
  })
})

describe('drafts above the box', () => {
  const draft = (over: Record<string, unknown> = {}) => ({ id: 7, conversationId: 41, threadId: null, text: 'Berth 3 is free after noon.', revision: 1, madeBy: 'claude' as const, changedBy: 'claude' as const, at: ago(3), changedAt: ago(3), ...over })

  test('a draft of Claude’s waits, marked not sent, and sending it is the person’s press, once', async () => {
    const w = await pane('chat:channel:41')
    w.meet.drafts.push(draft())
    await w.again()
    expect(w.m.q('chat-drafts')).not.toBeNull()
    expect(w.m.q('chat-draft')?.textContent).toContain('Claude wrote a draft')
    expect(w.m.q('chat-draft')?.textContent).toContain('Not sent')
    expect(w.m.q('chat-draft-text')?.textContent).toBe('Berth 3 is free after noon.')
    expect(sends(w)).toHaveLength(0)
    await w.m.click(w.m.q('chat-draft-send'), 400)
    expect(w.meet.sendAsked.draftSends).toHaveLength(1)
    expect(w.meet.sendAsked.draftSends[0]).toMatchObject({ draftId: 7, revision: 1 })
    expect(w.m.q('chat-draft')).toBeNull()
    expect(lineOf(w, 'Berth 3 is free after noon.')).toHaveLength(1)
    expect(stateOf(w)).toEqual(['sending'])
    await w.m.unmount()
  })

  test('Change saves the person’s own words for that version, and Discard drops it unsent', async () => {
    const w = await pane('chat:channel:41')
    w.meet.drafts.push(draft())
    await w.again()
    await w.m.click(w.m.q('chat-draft-edit'))
    await w.m.type(w.m.q('chat-draft-input'), 'Berth 3 is free after one.')
    await w.m.click(w.m.q('chat-draft-save'), 300)
    expect(w.meet.sendAsked.draftChanges).toEqual([{ draftId: 7, revision: 1, text: 'Berth 3 is free after one.' }])
    expect(w.m.q('chat-draft-text')?.textContent).toBe('Berth 3 is free after one.')
    expect(w.m.q('chat-draft')?.textContent).toContain('Your draft')
    await w.m.click(w.m.q('chat-draft-discard'), 300)
    expect(w.meet.sendAsked.draftDiscards).toEqual([7])
    expect(w.m.q('chat-draft')).toBeNull()
    expect(sends(w)).toHaveLength(0)
    expect(w.meet.sendAsked.draftSends).toHaveLength(0)
    await w.m.unmount()
  })

  test('a draft Claude changed while it was read is refused, in words, and the new version is read again', async () => {
    const w = await pane('chat:channel:41')
    w.meet.drafts.push(draft())
    await w.again()
    const held = w.meet.drafts[0]
    if (held) Object.assign(held, { revision: 2, text: 'A newer version.' })
    await w.m.click(w.m.q('chat-draft-send'), 400)
    expect(w.m.q('chat-draft-say')?.textContent).toContain('changed')
    expect(w.m.q('chat-draft-text')?.textContent).toBe('A newer version.')
    expect(lineOf(w, 'Berth 3 is free after noon.')).toHaveLength(0)
    await w.m.unmount()
  })

  test('a teammate sees none', async () => {
    const w = await pane('chat:channel:43')
    w.meet.drafts.push(draft({ conversationId: 43 }))
    await w.again()
    expect(w.m.q('chat-drafts')).toBeNull()
    await w.m.unmount()
  })
})
