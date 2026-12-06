// Words and controls that name a part of the space follow the install's switch for it: no chat with the assistant where `assistant` is off, no call or Phone named in Meet's empty pane where `calls` and `phone` are off, no
// Gmail in the words of an install without it. The full install, where everything is on, reads as it always did.
import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { northfield, T0 } from '../../workspace/test/helpers'
import { meOf } from '../src/app'
import { DraftCard } from '../src/client/Conversation'
import { ConversationsScreen } from '../src/client/Conversations'
import { askingWords, stuckWords } from '../src/client/HandWork'
import { fromOptions } from '../src/client/newmailRules'
import { ClaudeSendingPanel } from '../src/client/Settings'
import { EVERYTHING_ON, SwitchesContext, type SwitchesView } from '../src/client/switches'
import { draftViewOf } from '../src/drafts'

const noop = () => undefined
const ME = meOf({ address: 'tessa@northfield.example', name: 'Tessa' }, northfield())
const draft = draftViewOf(
  { id: 'd', conversationId: 't', contactId: 'c', toName: 'Priya', to: 'priya@harbor.example', cc: [], subject: 'Hello', text: 'hi', rev: 1, author: 'claude' as const, stuck: false, at: T0, kind: 'email' as const },
  { through: 3, canReply: true },
)
const within = (switches: SwitchesView, node: React.ReactNode) => renderToStaticMarkup(<SwitchesContext.Provider value={switches}>{node}</SwitchesContext.Provider>)
const card = () => <DraftCard draft={draft} state={undefined} zone="UTC" onSend={noop} onDismiss={noop} onChanged={noop} />
const meetPane = (me: typeof ME) =>
  renderToStaticMarkup(
    <ConversationsScreen me={me} now={T0} answer={null} loading={false} problem={null} view="all" who="all" onWho={() => undefined} query="" onQuery={() => undefined} results={null} live="off" selected={null} go={() => undefined} scope="chat" />,
  )
const withSwitches = (over: Partial<SwitchesView>) => ({ ...ME, switches: { ...ME.switches, ...over } })

describe('the assistant', () => {
  test('a draft card has its chat where the assistant is on, and no chat and no word of it where it is off', () => {
    expect(within(EVERYTHING_ON, card())).toContain('data-testid="open-chat"')
    const off = within({ ...EVERYTHING_ON, assistant: false }, card())
    expect(off).not.toContain('data-testid="open-chat"')
    expect(off).not.toMatch(/assistant/i)
  })
})

describe('Meet’s empty pane', () => {
  test('names a call and the Phone where the install has them, and only what it has otherwise', () => {
    expect(meetPane(ME)).toContain('A channel, a direct message, a call or the Phone opens here.')
    expect(meetPane(withSwitches({ phone: false }))).toContain('A channel, a direct message or a call opens here.')
    expect(meetPane(withSwitches({ calls: false }))).toContain('A channel, a direct message or the Phone opens here.')
    expect(meetPane(withSwitches({ calls: false, phone: false }))).toContain('A channel or a direct message opens here.')
  })
})

describe('Gmail', () => {
  test('the From box says "else your own Gmail" where the install has Gmail, and does not where it has not', () => {
    expect(fromOptions(null)[0]?.label).toBe('Automatic: where they last wrote to, else your own Gmail')
    expect(fromOptions(null, false)[0]?.label).toBe('Automatic: where they last wrote to')
  })

  test('Claude’s sending says Gmail has been asked where it has Gmail, and the mail server where it has not', () => {
    const panel = (switches: SwitchesView) => within(switches, <ClaudeSendingPanel state={{ enabled: true, changedAt: null }} busy={false} asking={false} onChange={noop} onAsk={noop} onCancel={noop} />)
    expect(panel(EVERYTHING_ON)).toContain('that Gmail has already been asked for')
    const off = panel({ ...EVERYTHING_ON, gmail: false })
    expect(off).toContain('that the mail server has already been asked for')
    expect(off).not.toContain('Gmail')
  })
})

describe('a stuck send', () => {
  const stuck = { sentFrom: undefined as never, to: 'priya@harbor.example' }
  test('names Gmail and its Sent only where the install has Gmail, and the Gmail install reads as it did', () => {
    expect(stuckWords(stuck)).toBe('Sending, or the send never finished. Gmail did not say whether this went out, so it has not been sent again. Check Gmail Sent, then say which it was.')
    expect(askingWords(stuck, 'out')).toBe('Gmail Sent shows this message. This removes the stuck draft; Gmail’s own copy is the record.')
    expect(askingWords(stuck, 'not')).toBe('Gmail Sent does not show this message. This makes it a draft again. If it did go out, sending it again delivers it twice.')
    for (const words of [stuckWords(stuck, false), askingWords(stuck, 'out', false), askingWords(stuck, 'not', false)]) expect(words).not.toMatch(/gmail/i)
  })
})
