// A channel's "Who can see it", as a browser runs it in a stand-in DOM over the Worker's own functions and a stand-in meet: the word Private or Open, the switch only where meet says the person may, a question
// before a channel is made Open (its whole history is then read by everyone at the company) and none before it is made Private, and what the switch posts. The DOM is registered for this file only.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { COMPANY, chatWorker, mount, realFetch, said } from './threads-support'

beforeAll(() => {
  GlobalRegistrator.register()
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
  globalThis.fetch = realFetch
})

async function panel(conversationId: number, o: { owner?: boolean; rooms?: Record<number, { createdByMe: boolean; members: string[] }>; private?: number[] } = {}) {
  const w = chatWorker({ history: { 21: [said(1, 'priya', 'Hello')] }, ...o })
  const { ChannelPanel } = await import('../src/client/Channels')
  let changed = 0
  const m = await mount((h) => h(ChannelPanel, { conversationId, go: () => undefined, onChanged: () => changed++ }))
  return { ...w, m, changed: () => changed, switches: () => w.calls.filter((c) => c.method === 'POST' && (c.body as { do?: string })?.do === 'privacy') }
}

describe('who can see a channel', () => {
  test('an Open channel says Open and who can see it; a Private one says Private and is not in Browse', async () => {
    const open = await panel(21)
    expect(open.m.q('privacy-now')?.textContent).toBe('Open')
    expect(open.m.q('privacy-note')?.textContent).toBe(`Everyone at ${COMPANY} can see it in Browse and read it after joining.`)
    expect(open.m.q('privacy-row')?.textContent).toContain('Who can see it')
    await open.m.unmount()
    const closed = await panel(22)
    expect(closed.m.q('privacy-now')?.textContent).toBe('Private')
    expect(closed.m.q('privacy-note')?.textContent).toContain('Only the people in it')
    await closed.m.unmount()
  })

  test('making a Private channel Open asks first, in the company’s name; Cancel changes nothing', async () => {
    const w = await panel(22)
    expect(w.m.q('privacy-switch')?.textContent).toBe('Make it open')
    await w.m.click(w.m.q('privacy-switch'))
    expect(w.m.q('ask')?.textContent).toContain(`Everyone at ${COMPANY} will be able to read its whole history`)
    expect(w.m.q('ask-yes')?.textContent).toBe('Make it open')
    expect(w.m.q('ask-no')?.textContent).toBe('Cancel')
    expect(w.switches()).toHaveLength(0)
    await w.m.click(w.m.q('ask-no'))
    expect(w.m.q('ask')).toBeNull()
    expect(w.switches()).toHaveLength(0)
    expect(w.m.q('privacy-now')?.textContent).toBe('Private')
    await w.m.unmount()
  })

  test('the yes of the question makes it Open once, and the channel and its list are read again', async () => {
    const w = await panel(22)
    await w.m.click(w.m.q('privacy-switch'))
    await w.m.click(w.m.q('ask-yes'), 300)
    expect(w.switches().map((c) => c.body)).toEqual([{ do: 'privacy', conversationId: 22, privacy: 'open' }])
    expect(w.m.q('privacy-now')?.textContent).toBe('Open')
    expect(w.m.q('privacy-switch')?.textContent).toBe('Make it private')
    expect(w.changed()).toBe(1)
    expect(w.m.text()).toContain('It is open now.')
    await w.m.unmount()
  })

  test('making an Open channel Private asks nothing: one press, one change', async () => {
    const w = await panel(21)
    expect(w.m.q('privacy-switch')?.textContent).toBe('Make it private')
    await w.m.click(w.m.q('privacy-switch'), 300)
    expect(w.m.q('ask')).toBeNull()
    expect(w.switches().map((c) => c.body)).toEqual([{ do: 'privacy', conversationId: 21, privacy: 'private' }])
    expect(w.m.q('privacy-now')?.textContent).toBe('Private')
    expect(w.m.q('privacy-note')?.textContent).toContain('Only the people in it')
    expect(w.changed()).toBe(1)
    await w.m.unmount()
  })

  test('where meet does not let the person switch it, there is no switch: the word is all there is', async () => {
    const w = await panel(21, { owner: false, rooms: { 21: { createdByMe: false, members: ['p-priya'] }, 22: { createdByMe: false, members: ['p-priya'] } } })
    expect(w.m.q('privacy-now')?.textContent).toBe('Open')
    expect(w.m.q('privacy-switch')).toBeNull()
    await w.m.unmount()
  })

  test('meet’s refusal is said in its own words and the word does not change', async () => {
    const w = await panel(21)
    const change = w.meet.changeChannel
    w.meet.changeChannel = async () => ({ ok: false, kind: 'refused', reason: 'bad-request', message: 'This channel cannot be changed just now.' }) as Awaited<ReturnType<typeof change>>
    await w.m.click(w.m.q('privacy-switch'), 300)
    expect(w.m.text()).toContain('This channel cannot be changed just now.')
    expect(w.m.q('privacy-now')?.textContent).toBe('Open')
    await w.m.unmount()
  })
})
