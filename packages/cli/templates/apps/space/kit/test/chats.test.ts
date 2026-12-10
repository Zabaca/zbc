import { describe, expect, test } from 'bun:test'
import { createInstall } from '../../packages/workspace/src'
import { NORTHFIELD_DECLARATION, NORTHFIELD_INSTALL_FILE } from '../../packages/workspace/northfield'
import { InstallFileError, parseInstallFile } from '../install-file'
import { buildSpaceInstall, type KitInstance } from '../instances'

/**
 * A connected chat's door in the install kit: one Access application and one service token for each declared chat, named from the chat's id, and two Worker variables named from it. An install that declares no chat
 * makes the instances, variables and settings it always made.
 */
interface Made extends KitInstance {
  moduleName: string
  config: Record<string, unknown>
  imports: Made[]
  retain: boolean
}
const standIn = (moduleName: string) => ({
  instance: (options: { name: string; config: Record<string, unknown>; imports?: Made[]; retain?: boolean }): Made => ({ name: options.name, moduleName, config: options.config, imports: options.imports ?? [], retain: options.retain === true }),
})
const MODULES = { worker: standIn('worker'), access: standIn('access'), queue: standIn('queue'), bucket: standIn('bucket'), database: standIn('database') }
const PATHS = { worker: 'vendor/space/packages/space', formsMigrations: 'vendor/space/packages/forms/migrations', declaration: 'installs/brightwater/workspace.json' }

const GUESTS = {
  calls: { application: 'space.brightwater.test/r/*', policy: 'space.brightwater.test/r/* anyone (calls)' },
  chat: { application: 'space.brightwater.test/w/*', policy: 'space.brightwater.test/w/* anyone (chat)' },
  signing: { application: 'space.brightwater.test/s/*', policy: 'space.brightwater.test/s/* anyone (signers)' },
}

const declare = (over: Record<string, unknown> = {}) => ({
  company: { id: 'brightwater', name: 'Brightwater Builders', domain: 'brightwater.test', timeZone: 'America/Chicago' },
  access: { teamDomain: 'brightwater.cloudflareaccess.com' },
  space: { host: 'space.brightwater.test', sessionDuration: '730h' },
  formsService: { contact: 'office@brightwater.test' },
  people: [{ address: 'sam@brightwater.test', name: 'Sam', role: 'owner' }],
  sharedAddresses: [],
  switches: { calls: true },
  ...over,
})

const file = (chats?: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  account: { id: '0000000000000000000000000000e001' },
  worker: 'brightwater-space',
  stores: { formsBucket: 'brightwater-forms-files', formsDatabase: 'brightwater-forms-records' },
  rateLimits: { public: '8101', auth: '8102' },
  calls: { realtimeAppId: '0123456789abcdef0123456789abcdef', turnKeyId: 'fedcba9876543210fedcba9876543210' },
  access: {
    space: { application: 'space.brightwater.test', policy: 'space.brightwater.test allowed people' },
    forms: { application: 'space.brightwater.test/forms', policy: 'space.brightwater.test/forms allowed people' },
    ...(chats === undefined ? {} : { chats }),
    guests: GUESTS,
  },
  secrets: {
    forms: { dataKey: 'BRIGHTWATER_FORMS_DATA_KEY', sealKey: 'BRIGHTWATER_FORMS_SEAL_KEY', sealCertChain: 'BRIGHTWATER_FORMS_SEAL_CERT_CHAIN' },
    calls: { realtimeAppSecret: 'BRIGHTWATER_REALTIME_SECRET', turnKeyToken: 'BRIGHTWATER_TURN_TOKEN' },
    notifications: { vapidKey: 'BRIGHTWATER_VAPID_KEY' },
  },
  ...over,
})

const CHATS = [
  { id: 'harbor-chat', name: 'Harbor Chat', path: '/agent/chat-harbor' },
  { id: 'dock', name: 'Dock', person: 'sam@brightwater.test', path: '/agent/chat-dock' },
]
const door = (id: string, secret = id.toUpperCase().replace(/-/g, '_')) => ({ application: `space.brightwater.test/agent/chat-${id.split('-')[0]}`, token: `${id} bridge`, secret: `BRIGHTWATER_${secret}_DOOR_SECRET` })
const doors = (ids: string[]) => Object.fromEntries(ids.map((id) => [id, door(id)]))
const pair = (chats = CHATS, access: Record<string, unknown> = doors(chats.map((c) => c.id))) => ({
  declaration: declare({ connectedChats: chats, switches: { calls: true, connectedChats: true } }),
  installFile: file(access),
})
const build = (p: { declaration: unknown; installFile: unknown }) => buildSpaceInstall<Made>({ ...p, sopsNames: [], modules: MODULES, paths: PATHS })
const problems = (raw: unknown, decl: unknown): string => {
  try {
    parseInstallFile(raw, createInstall(decl))
    return ''
  } catch (e) {
    if (e instanceof InstallFileError) return e.problems.join('\n')
    throw e
  }
}

describe('a connected chat has a door of its own, named from its id', () => {
  test('each chat is one Access application named for its id, a token of its own and two Worker variables named from the id; the Worker imports each', () => {
    const made = build(pair())
    expect(made.all.map((i) => i.name)).toEqual(['forms-bucket', 'forms-database', 'space-access', 'space-forms-access', 'space-chat-harbor-chat-access', 'space-chat-dock-access', 'space-guest-calls', 'space-guest-chat', 'space-guest-signing', 'space'])
    expect(Object.keys(made.instances.chatAccess ?? {})).toEqual(['harbor-chat', 'dock'])
    const c = made.instances.chatAccess?.['harbor-chat']?.config as Record<string, unknown>
    expect([c.name, c.domain, c.serviceTokenName, c.serviceTokenSecret, c.emails, c.sessionDuration]).toEqual([
      'space.brightwater.test/agent/chat-harbor',
      'space.brightwater.test/agent/chat-harbor',
      'harbor-chat bridge',
      'BRIGHTWATER_HARBOR_CHAT_DOOR_SECRET',
      [],
      '0s',
    ])
    const space = made.instances.space.config as { workerVars: { name: string; from?: string; output?: string }[] }
    expect(space.workerVars).toContainEqual({ name: 'CF_ACCESS_AUD_CHAT_HARBOR_CHAT', from: 'space-chat-harbor-chat-access', output: 'aud' })
    expect(space.workerVars).toContainEqual({ name: 'CHAT_ACCESS_CLIENT_ID_HARBOR_CHAT', from: 'space-chat-harbor-chat-access', output: 'clientId' })
    expect(space.workerVars).toContainEqual({ name: 'CF_ACCESS_AUD_CHAT_DOCK', from: 'space-chat-dock-access', output: 'aud' })
    expect(space.workerVars).toContainEqual({ name: 'CHAT_ACCESS_CLIENT_ID_DOCK', from: 'space-chat-dock-access', output: 'clientId' })
    expect(made.instances.space.imports.map((i) => i.name)).toEqual(expect.arrayContaining(['space-chat-harbor-chat-access', 'space-chat-dock-access']))
  })

  test('an install with no chat makes the instances, variables and settings it always made, value for value', () => {
    const plain = build({ declaration: declare(), installFile: file() })
    expect(plain.instances.chatAccess).toBeUndefined()
    expect(plain.all.map((i) => i.name).some((n) => n.startsWith('space-chat-'))).toBe(false)
    const plainVars = (plain.instances.space.config as { workerVars: { name: string; from?: string; output?: string }[] }).workerVars
    expect(plainVars).toEqual([
      { name: 'CF_ACCESS_AUD', from: 'space-access', output: 'aud' },
      { name: 'CF_ACCESS_AUD_FORMS', from: 'space-forms-access', output: 'aud' },
    ])
    // Declaring chats changes the Worker's variables, its imports and the instance list by the chats' own and nothing else; the Worker's settings are the same.
    const chatty = build(pair())
    expect(JSON.stringify(chatty.settings)).toBe(JSON.stringify(plain.settings))
    const rest = (chatty.instances.space.config as { workerVars: { name: string; from?: string; output?: string }[] }).workerVars.filter((v) => !/^(CF_ACCESS_AUD_CHAT_|CHAT_ACCESS_CLIENT_ID_)/.test(v.name))
    expect(rest).toEqual(plainVars)
  })

  test('the bundled invented company builds, with its chat’s door among the instances', () => {
    const made = buildSpaceInstall<Made>({ declaration: NORTHFIELD_DECLARATION, installFile: NORTHFIELD_INSTALL_FILE, sopsNames: [], modules: MODULES, paths: PATHS })
    expect(made.all.map((i) => i.name)).toContain('space-chat-harbor-chat-access')
    expect((made.instances.chatAccess?.['harbor-chat']?.config as { domain: string }).domain).toBe('space.northfield.example/agent/chat-harbor')
  })
})

describe('the install file names a door for each declared chat', () => {
  test('whole, it is accepted; a chat with no door, a door for no chat and doors with no chats are refused', () => {
    const p = pair()
    expect(problems(p.installFile, p.declaration)).toBe('')
    const missing = pair(CHATS, { 'harbor-chat': door('harbor-chat') })
    expect(problems(missing.installFile, missing.declaration)).toContain('access.chats.dock: required')
    const extra = pair(CHATS, { ...doors(['harbor-chat', 'dock']), other: door('other') })
    expect(problems(extra.installFile, extra.declaration)).toContain('access.chats: unknown field "other"')
    const none = { declaration: pair().declaration, installFile: file() }
    expect(problems(none.installFile, none.declaration)).toContain('access.chats: required')
    expect(problems(file({ dock: door('dock') }), declare())).toContain('access.chats: only where the declaration lists connected chats')
  })

  test('no chat shares a token, a secret name or an application name with another chat or another door', () => {
    const sharedToken = pair(CHATS, { 'harbor-chat': door('harbor-chat'), dock: { ...door('dock'), token: 'harbor-chat bridge' } })
    expect(problems(sharedToken.installFile, sharedToken.declaration)).toContain('each machine door has a token of its own')
    const sharedSecret = pair(CHATS, { 'harbor-chat': door('harbor-chat'), dock: { ...door('dock'), secret: door('harbor-chat').secret } })
    expect(problems(sharedSecret.installFile, sharedSecret.declaration)).toContain("keeps its token's secret under a name of its own")
    const sharedApplication = pair(CHATS, { 'harbor-chat': door('harbor-chat'), dock: { ...door('dock'), application: door('harbor-chat').application } })
    expect(problems(sharedApplication.installFile, sharedApplication.declaration)).toContain('two applications have the same name')
  })

  test('a chat’s token may not repeat another machine’s', () => {
    const declaration = declare({
      texts: { path: '/agent/texts' },
      connectedChats: [CHATS[0]],
      switches: { calls: true, texts: true, connectedChats: true },
    })
    const texts = { application: 'space.brightwater.test/agent/texts', token: 'brightwater texts bridge', secret: 'BRIGHTWATER_TEXTS_DOOR_SECRET' }
    const f = file({ 'harbor-chat': { ...door('harbor-chat'), token: texts.token } })
    ;(f.access as Record<string, unknown>).texts = texts
    expect(problems(f, declaration)).toContain('each machine door has a token of its own')
    const g = file({ 'harbor-chat': { ...door('harbor-chat'), secret: texts.secret } })
    ;(g.access as Record<string, unknown>).texts = texts
    expect(problems(g, declaration)).toContain("keeps its token's secret under a name of its own")
    const h = file({ 'harbor-chat': door('harbor-chat') })
    ;(h.access as Record<string, unknown>).texts = texts
    expect(problems(h, declaration)).toBe('')
  })
})
