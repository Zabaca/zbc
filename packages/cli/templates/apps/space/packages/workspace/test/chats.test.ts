import { describe, expect, test } from 'bun:test'
import { CHAT_CALLS, CHAT_STATES, chatEnvNames, chatInstanceName, connectedChatRoute, createInstall, DeclarationError, parseDeclaration } from '../src'
import { NORTHFIELD_FILE, PINECREST_FILE, readJson } from './helpers'

/**
 * Connected chats in the company layer: the declaration's switch and list, what the install answers, the door's route and the names the kit and the Worker share. An invented company, and Northfield's own chat.
 */
const lane = () => structuredClone(readJson(PINECREST_FILE)) as Record<string, any>
const BAY = { id: 'bay-chat', name: 'Bay Chat', path: '/agent/chat-bay' }
const withChats = (chats: unknown[] = [BAY], over: Record<string, unknown> = {}) => {
  const raw = lane()
  raw.connectedChats = chats
  raw.switches = { connectedChats: true, ...over }
  return raw
}
function problems(raw: unknown): string {
  try {
    parseDeclaration(raw)
  } catch (e) {
    if (e instanceof DeclarationError) return e.problems.join('\n')
    throw e
  }
  return ''
}

describe('the connectedChats switch and list', () => {
  test('off by default; on, it takes a list and gives each chat its door', () => {
    expect(parseDeclaration(lane()).switches.connectedChats).toBe(false)
    expect(createInstall(lane()).connectedChats()).toEqual([])
    const install = createInstall(withChats([BAY, { id: 'dock', name: 'Dock', path: '/agent/chat-dock', icon: 'dock.svg', person: 'Corin@Pinecrest.test', people: ['dana@pinecrest.test'] }]))
    expect(install.has('connectedChats')).toBe(true)
    expect(install.connectedChats()).toEqual([
      { id: 'bay-chat', name: 'Bay Chat', icon: null, person: 'lane@pinecrest.test', people: [], path: '/agent/chat-bay', domain: 'space.pinecrest.test/agent/chat-bay', url: 'https://space.pinecrest.test/agent/chat-bay' },
      { id: 'dock', name: 'Dock', icon: 'dock.svg', person: 'corin@pinecrest.test', people: ['dana@pinecrest.test'], path: '/agent/chat-dock', domain: 'space.pinecrest.test/agent/chat-dock', url: 'https://space.pinecrest.test/agent/chat-dock' },
    ])
  })

  test('the person it listens as is the owner unless another is named, and chats are found by id and copied', () => {
    const install = createInstall(withChats())
    expect(install.connectedChat('bay-chat')?.person).toBe('lane@pinecrest.test')
    expect(install.connectedChat('nope')).toBeNull()
    const copy = install.connectedChats()
    copy[0]?.people.push('x@pinecrest.test')
    if (copy[0]) copy[0].name = 'Changed'
    expect(install.connectedChat('bay-chat')).toMatchObject({ name: 'Bay Chat', people: [] })
  })

  test('the Northfield install declares one, listening as its owner', () => {
    const install = createInstall(readJson(NORTHFIELD_FILE))
    expect(install.connectedChats().map((c) => [c.id, c.person, c.path])).toEqual([['harbor-chat', 'tessa@northfield.example', '/agent/chat-harbor']])
  })

  test('a list without the switch, and the switch without a list, are refused', () => {
    const raw = lane()
    raw.connectedChats = [BAY]
    expect(problems(raw)).toContain('connectedChats: only where the connectedChats switch is on')
    const on = lane()
    on.switches = { connectedChats: true }
    expect(problems(on)).toContain('connectedChats: the connectedChats switch is on, so at least one chat is required')
  })

  test('a list of 1 to 10 chats, each an object with its own id', () => {
    expect(problems(withChats([]))).toContain('connectedChats: a list of 1 to 10 chats')
    expect(problems(withChats('x' as never))).toContain('connectedChats: a list of 1 to 10 chats')
    const eleven = Array.from({ length: 11 }, (_, n) => ({ id: `chat-${String.fromCharCode(97 + n)}`, name: `Chat ${n}`, path: `/agent/chat-${String.fromCharCode(97 + n)}` }))
    expect(problems(withChats(eleven))).toContain('connectedChats: a list of 1 to 10 chats')
    expect(problems(withChats(eleven.slice(0, 10)))).toBe('')
    expect(problems(withChats(['bay']))).toContain('connectedChats[0]: an object')
    expect(problems(withChats([BAY, { ...BAY, name: 'Other', path: '/agent/chat-other' }]))).toContain('connectedChats[1].id: bay-chat is declared twice')
  })

  test('an id is a slug of 2 to 24 characters starting with a letter', () => {
    for (const id of ['a', 'Bay', '1bay', 'bay_chat', 'bay chat', '-bay', 'bay-', 'x'.repeat(25), '', 7]) {
      expect(problems(withChats([{ ...BAY, id }])), String(id)).toContain('connectedChats[0].id: a slug of 2 to 24')
    }
    for (const id of ['ab', 'bay-2', 'x'.repeat(24)]) expect(problems(withChats([{ ...BAY, id }])), id).toBe('')
  })

  test('a name is one line of at most 40 characters', () => {
    for (const name of ['', '   ', 'x'.repeat(41), 'bell\u0007', 7]) expect(problems(withChats([{ ...BAY, name }])), String(name)).toContain('connectedChats[0].name: one line of at most 40 characters')
    // Whitespace, a line break included, is collapsed to one space.
    expect(createInstall(withChats([{ ...BAY, name: '  Bay \n  Chat ' }])).connectedChat('bay-chat')?.name).toBe('Bay Chat')
  })

  test('an icon is the name of an SVG or PNG beside the declaration', () => {
    for (const icon of ['icon.gif', '../icon.svg', '/icon.svg', 'dir/icon.png', 'icon', '.svg', 7]) expect(problems(withChats([{ ...BAY, icon }])), String(icon)).toContain('connectedChats[0].icon:')
    for (const icon of ['icon.svg', 'Tile-1.png']) expect(problems(withChats([{ ...BAY, icon }])), icon).toBe('')
  })

  test('the person is one of this install, and the named people are people of it, each once, not the person, and not an empty list', () => {
    expect(problems(withChats([{ ...BAY, person: 'ghost@pinecrest.test' }]))).toContain('connectedChats[0].person: ghost@pinecrest.test is not a person of this install')
    expect(problems(withChats([{ ...BAY, people: ['ghost@pinecrest.test'] }]))).toContain('connectedChats[0].people: ghost@pinecrest.test is not a person of this install')
    expect(problems(withChats([{ ...BAY, people: ['dana@pinecrest.test', 'dana@pinecrest.test'] }]))).toContain('is listed twice')
    expect(problems(withChats([{ ...BAY, people: [] }]))).toContain('connectedChats[0].people: a list of the work addresses')
    expect(problems(withChats([{ ...BAY, people: ['lane@pinecrest.test'] }]))).toContain('connectedChats[0].people: lane@pinecrest.test is the person the chat listens as')
    expect(problems(withChats([{ ...BAY, person: 'dana@pinecrest.test', people: ['dana@pinecrest.test'] }]))).toContain('is the person the chat listens as')
    expect(problems(withChats([{ ...BAY, people: ['dana@pinecrest.test', 'corin@pinecrest.test'] }]))).toBe('')
  })

  test('an unknown field is refused', () => {
    expect(problems(withChats([{ ...BAY, service: 'x' }]))).toContain('connectedChats[0]: unknown field "service"')
  })

  test('a path is a path of the space of its own, held apart from every other door and every other chat', () => {
    for (const path of ['agent/chat', '/agent/chat/', '/Agent/Chat', '', 7]) expect(problems(withChats([{ ...BAY, path }])), String(path)).toContain('connectedChats[0].path: a path of the space such as')
    for (const path of ['/api', '/api/chat', '/today', '/meet/chat']) expect(problems(withChats([{ ...BAY, path }])), path).toContain("is the space's own")
    const other = (extra: Record<string, unknown>, chats: unknown[]) => {
      const raw = withChats(chats, { texts: true, ...Object.fromEntries(Object.keys(extra).map(() => [] as never)) })
      raw.texts = { path: '/agent/texts' }
      return raw
    }
    for (const path of ['/agent/texts', '/agent/texts/more', '/agent']) expect(problems(other({}, [{ ...BAY, path }])), path).toContain("is another machine's door or inside it")
    const two = [BAY, { id: 'dock', name: 'Dock', path: '/agent/chat-bay/dock' }]
    expect(problems(withChats(two))).toContain("connectedChats[1].path: /agent/chat-bay/dock is another machine's door or inside it")
    expect(problems(withChats([two[1] as never, BAY]))).toContain("connectedChats[1].path: /agent/chat-bay is another machine's door or inside it")
    expect(problems(withChats([BAY, { id: 'dock', name: 'Dock', path: '/agent/chat-bay2' }]))).toBe('')
  })

  test('a path inside or containing the other machines’ doors is refused, whichever the declaration lists first', () => {
    const raw = withChats([BAY], { texts: true, claudeScript: true })
    raw.texts = { path: '/agent/chat-bay/texts' }
    raw.agent = { path: '/agent/inbox' }
    expect(problems(raw)).toContain("connectedChats[0].path: /agent/chat-bay is another machine's door")
  })
})

describe('the route of a chat’s door', () => {
  const install = createInstall(withChats([BAY, { id: 'dock', name: 'Dock', path: '/agent/chat-dock' }]))

  test('a path under a chat’s door is on it, as Access matches a path (without regard to case), and an /api/ path is forwarded', () => {
    const route = connectedChatRoute(install, '/agent/chat-bay/api/push')
    expect(route).toMatchObject({ on: true, forward: '/api/push', chat: { id: 'bay-chat' } })
    expect(connectedChatRoute(install, '/AGENT/Chat-Bay/api/work')).toMatchObject({ on: true, forward: '/api/work', chat: { id: 'bay-chat' } })
    expect(connectedChatRoute(install, '/agent/chat-bay')).toMatchObject({ on: true, forward: null })
    expect(connectedChatRoute(install, '/agent/chat-bay/other')).toMatchObject({ on: true, forward: null })
  })

  test('a path that merely starts with the door’s name is not on it, and neither is any other path', () => {
    for (const path of ['/agent/chat-bayou/api/push', '/agent/chat-ba', '/agent', '/', '/api/push', '/agent/inbox/api/push']) expect(connectedChatRoute(install, path), path).toEqual({ on: false })
  })

  test('two chats do not answer for each other, and an install with none has no route', () => {
    expect(connectedChatRoute(install, '/agent/chat-dock/api/push')).toMatchObject({ on: true, chat: { id: 'dock' } })
    expect(connectedChatRoute(install, '/agent/chat-bay/api/push')).toMatchObject({ on: true, chat: { id: 'bay-chat' } })
    expect(connectedChatRoute(createInstall(lane()), '/agent/chat-bay/api/push')).toEqual({ on: false })
  })
})

describe('what the kit, the Worker and meet agree on', () => {
  test('a chat’s door instance and its two Worker variables are named from its id', () => {
    expect(chatInstanceName('bay-chat')).toBe('space-chat-bay-chat-access')
    expect(chatEnvNames('bay-chat')).toEqual({ aud: 'CF_ACCESS_AUD_CHAT_BAY_CHAT', clientId: 'CHAT_ACCESS_CLIENT_ID_BAY_CHAT' })
    expect(chatEnvNames('dock')).toEqual({ aud: 'CF_ACCESS_AUD_CHAT_DOCK', clientId: 'CHAT_ACCESS_CLIENT_ID_DOCK' })
    // Two ids never share a variable: a slug has no underscore, so hyphens and underscores cannot meet.
    const names = ['a-b', 'ab', 'a-b-c', 'ab-c', 'a-bc'].map((id) => chatEnvNames(id).aud)
    expect(new Set(names).size).toBe(names.length)
  })

  test('the calls a bridge makes and the words a card says', () => {
    expect([...CHAT_CALLS]).toEqual(['push', 'events', 'work', 'outcomes', 'status'])
    expect([...CHAT_STATES]).toEqual(['live', 'catching-up', 'service-unreachable', 'signed-out', 'paused', 'silent', 'waiting'])
  })
})
