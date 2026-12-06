// The Inbox's New message names and offers only the ways of writing to someone that the install has: email where it can send any, Telegram and texts where their switches are on. An install with email alone reads as email alone,
// with no Telegram or text line, button, hint or empty state anywhere on the button or the screen; the full install reads word for word as it always did. Rendered to markup from the `Me` the Worker sends (meOf).
import { createInstall } from '@space/workspace'
import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { NORTHFIELD_FILE, northfield, readJson, T0 } from '../../workspace/test/helpers'
import { meOf } from '../src/app'
import { ConversationsScreen } from '../src/client/Conversations'
import { type Channels, ALL_CHANNELS, buttonTitle, channelsOf, chooseLine, NewInboxMessageView, ways, type ViewProps, waysNamed } from '../src/client/NewInboxMessage'
import type { ConversationAnswer } from '../src/conversation'
import type { PeopleEntry } from '../src/people'

/** Northfield (every switch on) and the same install with Telegram and texts off: email only. */
const full = northfield()
const emailOnly = (() => {
  const d = structuredClone(readJson(NORTHFIELD_FILE)) as Record<string, any>
  d.switches.telegram = false
  d.switches.texts = false
  delete d.telegram
  delete d.texts
  return createInstall(d)
})()
/** The same install with no Gmail and no hosted mailboxes: the three Cloudflare business mailboxes alone (the Gmail one, Tessa's, is not an address it can send from). */
function install(change: (d: Record<string, any>) => void) {
  const d = structuredClone(readJson(NORTHFIELD_FILE)) as Record<string, any>
  change(d)
  return createInstall(d)
}
const cloudflareOnly = install((d) => {
  d.switches.gmail = false
  d.switches.hostedMailboxes = false
  delete d.gmailPush
  delete d.googleApp
  delete d.hostedMailboxes
  d.businesses = d.businesses.filter((b: { id: string }) => b.id !== 'northfield')
})
const hostedOnly = install((d) => {
  d.switches.gmail = false
  delete d.gmailPush
  delete d.googleApp
  d.cloudflareMailboxes = []
  d.businesses = d.businesses.map((b: Record<string, any>) => ({ ...b, mailboxes: [] }))
  d.switches.assistant = false
  d.switches.leads = false
  delete d.leads
})
const noMail = install((d) => {
  d.switches.gmail = false
  d.switches.hostedMailboxes = false
  d.switches.telegram = false
  d.switches.texts = false
  delete d.gmailPush
  delete d.googleApp
  delete d.hostedMailboxes
  delete d.telegram
  delete d.texts
  d.cloudflareMailboxes = []
  d.businesses = d.businesses.map((b: Record<string, any>) => ({ ...b, mailboxes: [] }))
  d.switches.assistant = false
  d.switches.leads = false
  delete d.leads
})
const who = { address: 'tessa@northfield.example', name: 'Tessa' }
const FULL_ME = meOf(who, full)
const EMAIL_ME = meOf(who, emailOnly)

const EMAIL_ONLY: Channels = { email: true, telegram: false, texts: false }
const TELEGRAM_ONLY: Channels = { email: false, telegram: true, texts: false }

const entry = (over: Partial<PeopleEntry> = {}): PeopleEntry =>
  ({
    key: 'priya@harbor.example',
    conversationKey: 'priya@harbor.example',
    said: { mail: true, chat: false },
    name: 'Priya Nair',
    side: 'outside',
    guest: false,
    automated: false,
    addresses: ['priya@harbor.example'],
    contactIds: [],
    contact: null,
    business: '',
    role: '',
    sendsFrom: null,
    client: null,
    suggestedClient: null,
    team: null,
    ...over,
  }) as PeopleEntry

/** Their conversation, holding a Telegram chat that takes a reply and a text chat: what a full install offers beside email. */
const answerWithChats = {
  threads: [
    { conversationId: 't-tg', kind: 'telegram', canReply: true, bulk: false, subject: '', telegramChat: undefined },
    { conversationId: 't-sms', kind: 'sms', canReply: false, bulk: false, subject: '', textChat: true },
    { conversationId: 't-mail', kind: 'email', canReply: true, bulk: false, subject: 'Hello' },
  ],
} as unknown as ConversationAnswer

const view = (channels: Channels, over: Partial<ViewProps> = {}) =>
  renderToStaticMarkup(
    <NewInboxMessageView channels={channels} q="" onQ={() => undefined} people={[entry()]} peopleProblem={null} picked={null} onPick={() => undefined} reach={null} reachProblem={null} onWay={() => undefined} onTyped={() => undefined} onBack={() => undefined} {...over} />,
  )

/** Every screen the New message has, for an install that has these channels: the list, a typed address, no one found, a person picked (with and without ways) and the problems. */
function everyScreen(channels: Channels): string[] {
  const priya = entry()
  const nobody = entry({ key: 'no-one', name: 'No One', addresses: [], said: { mail: false, chat: true } })
  return [
    view(channels),
    view(channels, { q: 'someone@new.example' }),
    view(channels, { people: [], q: '' }),
    view(channels, { people: [], q: 'zzz' }),
    view(channels, { peopleProblem: 'The people list could not be read just now.' }),
    view(channels, { picked: priya, reach: null }),
    view(channels, { picked: priya, reach: ways(priya, null, channels) }),
    view(channels, { picked: priya, reach: ways(priya, answerWithChats, channels) }),
    view(channels, { picked: nobody, reach: ways(nobody, null, channels) }),
    view(channels, { picked: priya, reach: ways(priya, null, channels), reachProblem: 'Their conversation could not be read just now.' }),
  ]
}

/** The words a person reads: markup without the `type="text"` of the search box. */
const words = (html: string) => html.replace(/type="text"/g, '')

describe('what an install has', () => {
  test('channelsOf reads email from what the install can send and Telegram and texts from their switches', () => {
    expect(channelsOf(FULL_ME)).toEqual(ALL_CHANNELS)
    expect(channelsOf(EMAIL_ME)).toEqual(EMAIL_ONLY)
  })
})

describe('mail, what the install can send', () => {
  test('meOf says mail for Gmail, for hosted mailboxes alone and for Cloudflare mailboxes alone, and not for an install with none', () => {
    expect(meOf(who, full).mail).toBe(true)
    expect(hostedOnly.has('gmail')).toBe(false)
    expect(meOf(who, hostedOnly).mail).toBe(true)
    expect(cloudflareOnly.has('gmail')).toBe(false)
    expect(meOf(who, cloudflareOnly).mail).toBe(true)
    expect(meOf(who, noMail).mail).toBe(false)
  })

  test('a Me from a Worker that has no mail field yet reads as email available: the full install reads as it did and an email-only one keeps its button', () => {
    const { mail: _gone, ...older } = FULL_ME
    expect(channelsOf(older as typeof FULL_ME)).toEqual(ALL_CHANNELS)
    const { mail: _gone2, ...olderEmailOnly } = EMAIL_ME
    expect(channelsOf(olderEmailOnly as typeof EMAIL_ME)).toEqual(EMAIL_ONLY)
    const button = renderToStaticMarkup(
      <ConversationsScreen me={older as typeof FULL_ME} now={T0} answer={null} loading={false} problem={null} view="all" who="all" onWho={() => undefined} query="" onQuery={() => undefined} results={null} live="off" selected={null} go={() => undefined} onNewMessage={() => undefined} />,
    )
    expect(button).toContain('title="Write to anyone, by email, Telegram or a text"')
    const emailOnlyButton = renderToStaticMarkup(
      <ConversationsScreen me={olderEmailOnly as typeof EMAIL_ME} now={T0} answer={null} loading={false} problem={null} view="all" who="all" onWho={() => undefined} query="" onQuery={() => undefined} results={null} live="off" selected={null} go={() => undefined} onNewMessage={() => undefined} />,
    )
    expect(emailOnlyButton).toContain('title="Write to anyone, by email"')
    expect(waysNamed(channelsOf(older as typeof FULL_ME))).toBe('email, Telegram or a text')
  })
})

describe('an install with email alone', () => {
  test('the button and every screen of New message name no Telegram and no text', () => {
    const button = renderToStaticMarkup(
      <ConversationsScreen me={EMAIL_ME} now={T0} answer={null} loading={false} problem={null} view="all" who="all" onWho={() => undefined} query="" onQuery={() => undefined} results={null} live="off" selected={null} go={() => undefined} onNewMessage={() => undefined} />,
    )
    expect(button).toContain('title="Write to anyone, by email"')
    for (const html of [button, ...everyScreen(EMAIL_ONLY)]) expect(words(html)).not.toMatch(/telegram|\btexts?\b|a text/i)
  })

  test('says only email: the line under the title, the box, the empty states and the way a person with no address is told', () => {
    const [list, typed, nobody, nomatch, problem, , picked, , none] = everyScreen(EMAIL_ONLY)
    expect(list).toContain('<div class="sub">Choose who it is to.</div>')
    expect(list).toContain('placeholder="A name or an email address"')
    expect(typed).toContain('Email someone@new.example')
    expect(nobody).toContain('No one yet. Type an email address to write to someone new.')
    expect(nomatch).toContain('No one by that name. Type their email address to write to them.')
    expect(problem).toContain('The people list could not be read just now.')
    expect(picked).toContain('data-way="email"')
    expect(picked).not.toContain('data-testid="nm-not"')
    expect(none).toContain('the space has no email address for them.')
  })

  test('a person with a Telegram chat and a text chat is offered their email and nothing else', () => {
    const priya = entry()
    const got = ways(priya, answerWithChats, EMAIL_ONLY)
    expect(got.ways).toEqual([{ kind: 'email', address: 'priya@harbor.example' }])
    expect(got.none).toEqual([])
  })
})

describe('an install with Telegram alone', () => {
  test('says nothing of email: no typed address, no email way, no word of an address', () => {
    for (const html of everyScreen(TELEGRAM_ONLY)) {
      expect(words(html)).not.toMatch(/email|e-mail|address/i)
      expect(html).not.toContain('data-testid="nm-typed"')
    }
    expect(buttonTitle(TELEGRAM_ONLY)).toBe('Write to anyone, by Telegram')
    expect(chooseLine(TELEGRAM_ONLY)).toBe('Choose who it is to.')
    expect(ways(entry(), answerWithChats, TELEGRAM_ONLY).ways.map((w) => w.kind)).toEqual(['telegram'])
  })
})

describe('the full install', () => {
  test('reads word for word as it did', () => {
    expect(buttonTitle(ALL_CHANNELS)).toBe('Write to anyone, by email, Telegram or a text')
    expect(chooseLine(ALL_CHANNELS)).toBe('Choose who it is to, then how: email, Telegram or a text.')
    const [list, typed, nobody, nomatch, , , picked, withChats, none] = everyScreen(ALL_CHANNELS)
    expect(list).toContain('<div class="sub">Choose who it is to, then how: email, Telegram or a text.</div>')
    expect(list).toContain('placeholder="A name or an email address"')
    expect(typed).toContain('Email someone@new.example')
    expect(nobody).toContain('No one yet. Type an email address to write to someone new.')
    expect(nomatch).toContain('No one by that name. Type their email address to write to them.')
    // Email, and the line that says how a Telegram chat begins.
    expect(picked).toContain('No Telegram chat with Priya Nair yet. Start one in Telegram: it appears here once it does, and you can write in it from the space.')
    expect(withChats).toContain('data-way="telegram"')
    expect(withChats).toContain('data-way="text"')
    expect(withChats).toContain('The space shows the chat. You send the text from your phone.')
    expect(none).toContain('There is no way to write to No One from here yet: the space has no email address and no chat for them.')
    const button = renderToStaticMarkup(
      <ConversationsScreen me={FULL_ME} now={T0} answer={null} loading={false} problem={null} view="all" who="all" onWho={() => undefined} query="" onQuery={() => undefined} results={null} live="off" selected={null} go={() => undefined} onNewMessage={() => undefined} />,
    )
    expect(button).toContain('title="Write to anyone, by email, Telegram or a text"')
  })

  test('an install with two of the ways names those two', () => {
    expect(chooseLine({ email: true, telegram: true, texts: false })).toBe('Choose who it is to, then how: email or Telegram.')
    expect(chooseLine({ email: true, telegram: false, texts: true })).toBe('Choose who it is to, then how: email or a text.')
    expect(buttonTitle({ email: false, telegram: true, texts: true })).toBe('Write to anyone, by Telegram or a text')
  })
})
