// The rooms of an outside chat as a browser runs them in a stand-in DOM, over the Worker's own functions and a stand-in meet: the band that says where a room lives and opens it there instead of a box to write in, the
// bot's and the service's lines with their tag and no buttons, a line the service deleted, a file as its name, the details with "Who can see it" and the switch only for the one person who may (with the question
// before Open), and a direct message that is never open. The DOM is registered for this file only.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { MeetConnectedConversation } from '@space/workspace'
import { type StandInChatMessage } from '../src/stand-ins'
import { COMPANY, ME, chatWorker, mount, realFetch } from './threads-support'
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
const room = (conversationId: number, roomKind: 'channel' | 'direct' | 'group', name: string, over: Partial<MeetConnectedConversation> = {}): MeetConnectedConversation => ({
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
  ...over,
})
const outside = (id: number, who: string, text: string, over: Partial<StandInChatMessage> = {}): StandInChatMessage => ({ id, at: ago(30 - id), authorId: 'chat:harbor-chat', authorName: who, text, mine: false, from: { kind: 'person', external: true }, readOnly: true, ...over })
const history = (): Record<number, StandInChatMessage[]> => ({
  41: [
    outside(1, 'Marta Ilves', 'Which berths are taken?'),
    outside(2, 'Harbor Bot', 'Berth 1 and 2 are taken.', { from: { kind: 'bot', external: true } }),
    outside(3, 'Marta Ilves', '[photo: lighthouse.png]'),
    { ...outside(4, 'Marta Ilves', ''), deleted: true },
  ],
  42: [outside(5, 'Rosa Alvarez', 'Hi')],
})

async function pane(key: string, o: { owner?: boolean; rooms?: MeetConnectedConversation[] } = {}) {
  const w = chatWorker({ history: history(), ...(o.owner !== undefined && { owner: o.owner }), connected: o.rooms ?? [room(41, 'channel', 'dock'), room(42, 'direct', 'Rosa Alvarez')] })
  const { ConversationPane } = await import('../src/client/Conversation')
  const m = await mount((h) => h(ConversationPane, { me: ME, scope: 'chat', convKey: key, fromClosed: false, refreshes: 0, onChanged: () => undefined, go: () => undefined }))
  return { ...w, m }
}

describe('a room of an outside chat in the conversation', () => {
  test('says where it lives and opens it there, with no box to write in', async () => {
    const { m } = await pane('chat:channel:41')
    expect(m.q('connected-band')?.textContent).toContain('This lives in Harbor Chat')
    expect(m.q<HTMLAnchorElement>('connected-open-link')?.getAttribute('href')).toBe('https://chat.example/rooms/41')
    expect(m.q<HTMLAnchorElement>('connected-open-link')?.getAttribute('rel')).toContain('noopener')
    expect(document.querySelector('textarea')).toBeNull()
    expect(m.q('convo-title')?.textContent).toBe('# dock')
    await m.unmount()
  })

  test('a direct message of one is not drawn as a channel', async () => {
    const { m } = await pane('chat:channel:42')
    expect(m.q('convo-title')?.textContent).toBe('Rosa Alvarez')
    expect(m.q('connected-band')?.textContent).toContain('Harbor Chat')
    await m.unmount()
  })

  test('a bot’s line carries its tag, a file is its name, a deleted line says so, and none has Edit, Delete or Reply', async () => {
    const { m } = await pane('chat:channel:41')
    const entries = m.all('entry')
    expect(entries).toHaveLength(4)
    expect(m.all('from-tag').map((t) => t.textContent)).toEqual(['Bot'])
    expect(m.text()).toContain('[photo: lighthouse.png]')
    expect(m.q('deleted-line')?.textContent).toBe('Message deleted')
    expect(m.all('msg-edit')).toHaveLength(0)
    expect(m.all('msg-delete')).toHaveLength(0)
    expect(m.all('msg-reply')).toHaveLength(0)
    await m.unmount()
  })
})

describe('its details', () => {
  async function details(conversationId: number, o: { owner?: boolean; rooms?: MeetConnectedConversation[] } = {}) {
    const w = chatWorker({ history: history(), ...(o.owner !== undefined && { owner: o.owner }), connected: o.rooms ?? [room(41, 'channel', 'dock'), room(42, 'direct', 'Rosa Alvarez')] })
    const { ConnectedPanel } = await import('../src/client/Channels')
    let changed = 0
    const m = await mount((h) => h(ConnectedPanel, { conversationId, onChanged: () => changed++ }))
    return { ...w, m, changed: () => changed, switches: () => w.calls.filter((c) => c.method === 'POST' && (c.body as { do?: string })?.do === 'privacy') }
  }

  test('say where it lives, how to open it there, and who can see it', async () => {
    const w = await details(41)
    expect(w.m.q('connected-from')?.textContent).toContain('Harbor Chat')
    expect(w.m.q<HTMLAnchorElement>('connected-link')?.textContent).toBe('Open it in Harbor Chat')
    expect(w.m.q('privacy-now')?.textContent).toBe('Private')
    expect(w.m.q('privacy-row')?.textContent).toContain('Who can see it')
    expect(w.m.q('connected-members')?.textContent).toContain('Listens as Harbor Chat')
    await w.m.unmount()
  })

  test('making a channel Open asks first, in the company’s name, and the yes makes it Open once', async () => {
    const w = await details(41)
    await w.m.click(w.m.q('privacy-switch'))
    expect(w.m.q('ask')?.textContent).toContain(`Everyone at ${COMPANY} will be able to read its whole history`)
    expect(w.switches()).toHaveLength(0)
    await w.m.click(w.m.q('ask-yes'), 300)
    expect(w.switches().map((c) => c.body)).toEqual([{ do: 'privacy', conversationId: 41, privacy: 'open', }])
    expect(w.m.q('privacy-now')?.textContent).toBe('Open')
    expect(w.m.q('privacy-switch')?.textContent).toBe('Make it private')
    expect(w.changed()).toBe(1)
    await w.m.unmount()
  })

  test('a direct message has no switch and says it is never open', async () => {
    const w = await details(42)
    expect(w.m.q('privacy-switch')).toBeNull()
    expect(w.m.q('privacy-note')?.textContent).toContain('never open to everyone')
    await w.m.unmount()
  })

  test('a person who is not the one the chat listens as has no switch', async () => {
    const w = await details(41, { owner: false })
    expect(w.m.q('privacy-now')?.textContent).toBe('Private')
    expect(w.m.q('privacy-switch')).toBeNull()
    await w.m.unmount()
  })
})
