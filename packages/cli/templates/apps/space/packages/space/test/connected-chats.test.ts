// Connected chats' cards and Pause in the space, driven through the real router with a stand-in meet behind the binding. What is asserted is what a person sees or what is refused: both paths are behind the
// sign-in, Pause goes through the one POST guard, a body that is not what Pause takes is a 400 before meet is asked, meet's refusals arrive in meet's words, a lost write is never asked again, and the paths are not there
// where the install has the switch off. The rules themselves (whose chat it is, who may pause, what the states are) are meet's, proved in packages/meet.
import { describe, expect, test } from 'bun:test'
import type { MeetConnectedChat } from '@space/workspace'
import { northfield } from '../../workspace/test/helpers'
import { parseChatPause } from '../src/connected-chats'
import { standInChatCard, standInInbox, standInMeet } from '../src/stand-ins'
import type { ViewAnswer } from '../src/views'
import { NORTHFIELD_TEAM, ago, channel, dm, person, world } from './world'

const ORIGIN = 'https://space.northfield.example'
const CHATS = '/api/meet/chats'
const PAUSE = '/api/meet/chat-pause'
const priya = person('p-priya', 'Priya Natarajan', 'priya@northfield.example', 'teammate')

async function asOwner(o: { noMeet?: boolean; cards?: MeetConnectedChat[] } = {}) {
  const inbox = standInInbox([], [])
  const meet = standInMeet({ direct: [dm(11, priya, ago(5), 0, 'Hi')], channels: [channel(21, 'launch', ago(60), 0)] }, { ...(o.cards && { connectedChats: o.cards }) })
  const w = await world(northfield(), NORTHFIELD_TEAM, o.noMeet ? { inbox } : { inbox, meet }, undefined, { answerWithinMs: 60, writeWithinMs: 200 })
  const jwt = await w.signIn('tessa@northfield.example')
  const get = async <T>(path: string) => {
    const res = await w.call(path, { jwt })
    return { status: res.status, body: (await res.json().catch(() => null)) as T }
  }
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    w.call(path, { method: 'POST', jwt, headers: { origin: ORIGIN, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
  const answer = async <T>(body: unknown): Promise<ViewAnswer<T>> => (await (await post(PAUSE, body)).json()) as ViewAnswer<T>
  return { w, jwt, meet, get, post, answer }
}

describe('the cards', () => {
  test('are meet’s list as it is, one read', async () => {
    const s = await asOwner()
    const got = await s.get<ViewAnswer<MeetConnectedChat[]>>(CHATS)
    expect(got.status).toBe(200)
    expect(got.body).toMatchObject({ result: 'ok' })
    const cards = (got.body as { value: MeetConnectedChat[] }).value
    expect(cards.map((c) => [c.id, c.name, c.state, c.mayPause])).toEqual([['harbor-chat', 'Harbor Chat', 'live', true]])
    expect(s.meet.chatAsked.reads).toBe(1)
  })

  test('a person with no chat to listen as gets an empty list, and meet not connected is said, not thrown', async () => {
    const none = await asOwner({ cards: [] })
    expect(((await none.get<ViewAnswer<MeetConnectedChat[]>>(CHATS)).body as { value: unknown[] }).value).toEqual([])
    const off = await asOwner({ noMeet: true })
    expect((await off.get<ViewAnswer<unknown>>(CHATS)).body).toMatchObject({ result: 'unreachable' })
  })

  test('an answer that is not the shape is not passed on', async () => {
    const s = await asOwner()
    s.meet.chatCards.push({ ...standInChatCard(Date.now()), id: 'bad', state: 'exploded' as never })
    expect((await s.get<ViewAnswer<unknown>>(CHATS)).body).not.toMatchObject({ result: 'ok' })
  })
})

describe('Pause is behind the sign-in and the one POST guard', () => {
  test('no sign-in, a cookie alone, a stranger and an assertion for another application are refused, and meet is never asked', async () => {
    const s = await asOwner()
    const stranger = await s.w.signIn('eve@elsewhere.test')
    const json = { origin: ORIGIN, 'content-type': 'application/json' }
    const body = JSON.stringify({ chat: 'harbor-chat', paused: true })
    expect((await s.w.call(CHATS)).status).toBe(401)
    expect((await s.w.call(CHATS, { jwt: stranger })).status).toBe(403)
    expect((await s.w.call(PAUSE, { method: 'POST', headers: json, body })).status).toBe(401)
    expect((await s.w.call(PAUSE, { method: 'POST', cookieJwt: s.jwt, headers: json, body })).status).toBe(401)
    expect((await s.w.call(PAUSE, { method: 'POST', jwt: stranger, headers: json, body })).status).toBe(403)
    expect((await s.w.call(PAUSE, { method: 'POST', jwt: await s.w.signInForms('tessa@northfield.example'), headers: json, body })).status).toBe(401)
    expect(s.meet.chatAsked).toEqual({ reads: 0, pauses: [] })
  })

  test('another site’s write, a body that is not JSON, other methods, a GET of Pause and a POST to the read are refused before meet is asked', async () => {
    const s = await asOwner()
    const body = { chat: 'harbor-chat', paused: true }
    expect((await s.post(PAUSE, body, { origin: 'https://evil.example' })).status).toBe(403)
    expect((await s.w.call(PAUSE, { method: 'POST', jwt: s.jwt, headers: { origin: ORIGIN, 'content-type': 'text/plain' }, body: JSON.stringify(body) })).status).toBe(415)
    expect((await s.w.call(PAUSE, { method: 'PUT', jwt: s.jwt, headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify(body) })).status).toBe(405)
    expect((await s.w.call(PAUSE, { jwt: s.jwt })).status).toBe(404)
    expect((await s.post(CHATS, {})).status).toBe(405)
    expect(s.meet.chatAsked.pauses).toEqual([])
  })

  test('a body that is not what Pause takes is a 400 and meet is not asked', async () => {
    const s = await asOwner()
    for (const bad of [{}, { chat: 'harbor-chat' }, { paused: true }, { chat: 7, paused: true }, { chat: 'Harbor Chat', paused: true }, { chat: '../x', paused: true }, { chat: 'harbor-chat', paused: 'yes' }, []]) {
      expect([bad, (await s.post(PAUSE, bad)).status]).toEqual([bad, 400])
    }
    expect(s.meet.chatAsked.pauses).toEqual([])
  })
})

describe('Pause', () => {
  test('pauses and resumes the chat, and the card then says so', async () => {
    const s = await asOwner()
    const paused = await s.answer<MeetConnectedChat>({ chat: 'harbor-chat', paused: true })
    expect(paused).toMatchObject({ result: 'ok', value: { id: 'harbor-chat', paused: true, state: 'paused' } })
    const cards = ((await s.get<ViewAnswer<MeetConnectedChat[]>>(CHATS)).body as { value: MeetConnectedChat[] }).value
    expect(cards[0]).toMatchObject({ paused: true, state: 'paused' })
    expect(await s.answer({ chat: 'harbor-chat', paused: false })).toMatchObject({ result: 'ok', value: { paused: false, state: 'live' } })
    expect(s.meet.chatAsked.pauses).toEqual([
      { chat: 'harbor-chat', paused: true },
      { chat: 'harbor-chat', paused: false },
    ])
  })

  test('meet’s refusals arrive in meet’s words: a chat that is not there, and a chat the person does not listen as', async () => {
    const s = await asOwner({ cards: [{ ...standInChatCard(Date.now()), mayPause: false, listensAs: { name: 'Priya', address: 'priya@northfield.example' } }] })
    expect(await s.answer({ chat: 'nope-chat', paused: true })).toMatchObject({ result: 'refused', reason: 'not-found' })
    expect(await s.answer({ chat: 'harbor-chat', paused: true })).toMatchObject({ result: 'refused', reason: 'not-admitted', message: 'Only Priya can pause this chat.' })
  })

  test('a write the space loses track of is outcome-unknown and is not asked again; meet not connected is said', async () => {
    const s = await asOwner()
    s.meet.script.write.push('throw', 'hang')
    expect(await s.answer({ chat: 'harbor-chat', paused: true })).toMatchObject({ result: 'outcome-unknown' })
    expect(await s.answer({ chat: 'harbor-chat', paused: true })).toMatchObject({ result: 'outcome-unknown' })
    expect(s.meet.chatAsked.pauses).toHaveLength(2)
    const none = await asOwner({ noMeet: true })
    expect(await none.answer({ chat: 'harbor-chat', paused: true })).toMatchObject({ result: 'unreachable' })
  })
})

describe('parseChatPause', () => {
  test('takes a slug and a boolean and drops anything else', () => {
    expect(parseChatPause({ chat: 'harbor-chat', paused: true, extra: 1 })).toEqual({ ok: true, value: { chat: 'harbor-chat', paused: true } })
    expect(parseChatPause({ chat: 'a', paused: true }).ok).toBe(false)
    expect(parseChatPause({ chat: 'harbor-chat' }).ok).toBe(false)
  })
})
