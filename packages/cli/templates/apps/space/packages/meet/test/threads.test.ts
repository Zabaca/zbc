// Threads in every Meet conversation, at the workspace's HTTP seam (the teammates' door and the guests' door): a post may name the message it answers, a reply to a reply goes under the first message of
// its thread, the Phone conversation takes none, a guest replies in a thread of a channel they are in, and a deleted first message keeps its line while it still has replies.
import { beforeEach, describe, expect, test } from 'bun:test'
import { ANA, type Harness, OWNER, harness } from './helpers'
import { type Actors, actors } from './workspace.helpers'

let h: Harness & Awaited<ReturnType<typeof harness>>
let a: Actors

beforeEach(async () => {
  h = (await harness({ devBypass: false })) as typeof h
  a = actors(h)
})

async function channel(as: string, name: string): Promise<number> {
  const r = await a.tm(as, 'POST', '/channels', { name, privacy: 'private' })
  expect(r.status).toBe(201)
  return r.json.conversation.id
}
const idOf = async (email: string): Promise<string> => (await a.tm(email, 'GET', '/bootstrap')).json.me.id
const say = (as: string, conv: number, text: string, extra: Record<string, unknown> = {}) => a.tm(as, 'POST', `/conversations/${conv}/messages`, { text, ...extra })
const history = async (as: string, conv: number) => (await a.tm(as, 'GET', `/conversations/${conv}/messages`)).json.messages as Array<{ id: number; text: string; replyTo?: number; replyCount?: number; deleted?: true; alsoInRoom?: true }>

describe('replying in a thread', () => {
  test('a reply names the first message of its thread, and a reply to a reply goes under that first message', async () => {
    const conv = await channel(OWNER, 'Acme')
    expect((await a.tm(OWNER, 'POST', `/channels/${conv}/members`, { person: await idOf(ANA) })).status).toBeLessThan(300)
    const first = (await say(OWNER, conv, 'first')).json.message
    const reply = (await say(ANA, conv, 'second', { replyTo: first.id })).json.message
    expect(reply.replyTo).toBe(first.id)
    const deeper = (await say(OWNER, conv, 'third', { replyTo: reply.id })).json.message
    expect(deeper.replyTo).toBe(first.id)
    const page = await history(OWNER, conv)
    expect(page.find((m) => m.id === first.id)?.replyCount).toBe(2)
    expect(page.find((m) => m.id === reply.id)?.replyTo).toBe(first.id)
    // The thread is read whole from any of its messages, oldest first.
    for (const of of [first.id, reply.id, deeper.id]) {
      const t = (await a.tm(ANA, 'GET', `/conversations/${conv}/thread/${of}`)).json.messages as Array<{ id: number }>
      expect(t.map((m) => m.id)).toEqual([first.id, reply.id, deeper.id])
    }
  })

  test('a reply to a message of another conversation, or to none, is refused and posts nothing', async () => {
    const one = await channel(OWNER, 'One')
    const two = await channel(OWNER, 'Two')
    const there = (await say(OWNER, two, 'elsewhere')).json.message
    expect((await say(OWNER, one, 'nope', { replyTo: there.id })).status).toBe(404)
    expect((await say(OWNER, one, 'nope', { replyTo: 9999 })).status).toBe(404)
    expect((await say(OWNER, one, 'nope', { replyTo: 'x' })).status).toBe(400)
    expect(await history(OWNER, one)).toHaveLength(0)
  })

  test('also in the channel is kept on the reply, and a reply counts as unread like any message', async () => {
    const conv = await channel(OWNER, 'Acme')
    await a.tm(OWNER, 'POST', `/channels/${conv}/members`, { person: await idOf(ANA) })
    const first = (await say(OWNER, conv, 'first')).json.message
    await a.tm(ANA, 'POST', `/conversations/${conv}/read`, { upTo: first.id })
    const reply = (await say(OWNER, conv, 'in a thread', { replyTo: first.id, alsoInRoom: true })).json.message
    expect(reply.alsoInRoom).toBe(true)
    const boot = (await a.tm(ANA, 'GET', '/bootstrap')).json
    expect(boot.conversations.find((c: { id: number }) => c.id === conv).unread).toBe(1)
  })

  test('a channel guest replies in a thread of their channel, and reads the whole thread', async () => {
    const conv = await channel(OWNER, 'Acme')
    const invited = await a.tm(OWNER, 'POST', `/channels/${conv}/invite`, { email: 'one@client.test', name: 'One' })
    expect(invited.status).toBe(201)
    const token = await a.signIn('one@client.test')
    const first = (await say(OWNER, conv, 'hello')).json.message
    const reply = await a.gu(token, 'POST', `/conversations/${conv}/messages`, { text: 'hi back', replyTo: first.id })
    expect(reply.status).toBe(201)
    expect(reply.json.message.replyTo).toBe(first.id)
    const t = await a.gu(token, 'GET', `/conversations/${conv}/thread/${first.id}`)
    expect((t.json.messages as unknown[]).length).toBe(2)
    // Not a thread of a conversation the guest is not in.
    const other = await channel(OWNER, 'Other')
    const m = (await say(OWNER, other, 'private')).json.message
    expect((await a.gu(token, 'GET', `/conversations/${other}/thread/${m.id}`)).status).toBe(404)
  })

  test('the Phone conversation takes no reply', async () => {
    const boot = (await a.tm(OWNER, 'GET', '/bootstrap')).json
    const phone = boot.conversations.find((c: { kind: string }) => c.kind === 'phone')
    if (!phone) return
    expect((await say(OWNER, phone.id, 'x', { replyTo: 1 })).status).toBe(403)
  })
})

describe('deleting the first message of a thread', () => {
  test('keeps its line while replies remain, and goes entirely once it has none', async () => {
    const conv = await channel(OWNER, 'Acme')
    const first = (await say(OWNER, conv, 'first')).json.message
    const reply = (await say(OWNER, conv, 'reply', { replyTo: first.id })).json.message
    expect((await a.tm(OWNER, 'DELETE', `/messages/${first.id}`)).status).toBe(200)
    const kept = (await history(OWNER, conv)).find((m) => m.id === first.id)
    expect(kept).toMatchObject({ text: '', deleted: true, replyCount: 1 })
    // A deleted line is not edited back to life.
    expect((await a.tm(OWNER, 'PATCH', `/messages/${first.id}`, { text: 'again' })).status).toBe(404)
    // With its only reply gone, deleting the line again takes it away.
    expect((await a.tm(OWNER, 'DELETE', `/messages/${reply.id}`)).status).toBe(200)
    expect((await a.tm(OWNER, 'DELETE', `/messages/${first.id}`)).status).toBe(200)
    expect(await history(OWNER, conv)).toHaveLength(0)
  })
})
