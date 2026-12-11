// A chat message the way /start drew it, in the space: its words with a link where there is one (a call link reads "Join call"), Edit and Delete where meet's `may` says the person
// may, and the "New" line where unread begins. Meet decides who may edit and delete, in its own words; this draws a button only where `may` says so, and shows what meet refuses.
//
// A message is TEXT. It is put in the page as text nodes, and a link is an <a> only for an address the in-call chat's rule accepts (http or https, a host, no embedded sign-in, a lookalike
// host shown as what it really opens: packages/meet/src/web/call/chat.ts `linkify`), opened in a new tab with rel="noopener noreferrer nofollow". The same rule /start applies.
import { CHAT_MAX } from '@space/meet/src/model'
import { messageParts } from '@space/meet/src/web/workspace/links'
import { type FormEvent, type KeyboardEvent, type ReactNode, useState } from 'react'
import type { ChatMessage } from '../history'
import { initials } from './format'
import { Glyph } from './icons'
import { Ask } from './settings-parts'
import type { OpenThread } from './threads'

/** What a conversation gives its messages for threads: the threads opened out in full, opening one (its first message, or any message of it) and closing it, and answering a message. Absent where the page offers no threads. */
export interface ThreadTools {
  open: ReadonlyMap<number, OpenThread>
  show(rootId: number, conversationId: number): void
  hide(rootId: number): void
  reply(message: ChatMessage): void
}

/** What a conversation gives its chat messages: where meet's address is (a link to a call on it reads "Join call"), and the two writes. Each answers null when it went through, or meet's words when it did not. */
export interface ChatTools {
  origin: string | null
  edit(messageId: number, text: string): Promise<string | null>
  remove(messageId: number): Promise<string | null>
  thread?: ThreadTools
  /** A connected conversation the person may write in: the service's name (for "Check <service>"), the person's own lines it has not confirmed (settled with `settle`, sent again with `retry`), and Reply on the service's own lines. */
  sends?: {
    service: string
    settle(messageId: number, went: boolean): Promise<string | null>
    retry(message: ChatMessage): Promise<string | null>
    /** A draft was sent: the conversation is read again. */
    afterDraft(): void
  }
}

/** The origin of meet's public address, or null where the page was not told one (a link to a call is then an ordinary link). */
export function meetOrigin(address: string | undefined): string | null {
  try {
    return address ? new URL(address).origin : null
  } catch {
    return null
  }
}

/** A message's words, with links. Joining the text of every part gives the message back exactly. */
export function ChatText({ text, origin }: { text: string; origin: string | null }) {
  // Without meet's address nothing can be told to be a call link, but an ordinary link is still one.
  const parts = messageParts(text, origin ?? 'https://call-links.invalid')
  return (
    <div className="msg-text" data-testid="chat-text">
      {parts.map((part, i) =>
        part.kind === 'link' ? (
          <a key={i} href={part.href} target="_blank" rel="noopener noreferrer nofollow" data-testid={part.label === 'Join call' ? 'join-call' : 'chat-link'}>
            {part.label}
          </a>
        ) : (
          <span key={i}>{part.text}</span>
        ),
      )}
    </div>
  )
}

/** The line over the first message that was unread when the conversation was opened. */
export function NewLine() {
  return (
    <div className="new-line" data-testid="new-line" role="separator" aria-label="New messages">
      <span>New</span>
    </div>
  )
}

/** What a line says of a message that was also sent to the conversation: the copy in the line of the conversation carries it, the one under its thread does not. */
export const ALSO_IN_CHANNEL = 'also sent to the channel'

/** A first message deleted while it still held replies: its words and its author are gone, the line is kept, and its replies still hang from it. */
export const DELETED_LINE = 'Message deleted'

export function ChatMessageRow({ message, name, at, tools, inThread = false, children }: { message: ChatMessage; name: string; at: ReactNode; tools?: ChatTools; /** Drawn under the message it answers: not marked as also sent to the channel. */ inThread?: boolean; /** What hangs under the message: its replies. */ children?: ReactNode }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(message.text)
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const may = tools ? message.may : undefined
  const sends = tools?.sends

  async function save(e?: FormEvent) {
    e?.preventDefault()
    if (!tools || busy || draft.trim() === '') return
    setBusy(true)
    const bad = await tools.edit(message.id, draft)
    setBusy(false)
    if (bad) setError(bad)
    else {
      setError(null)
      setEditing(false)
    }
  }
  async function settle(went: boolean) {
    if (!sends || busy) return
    setBusy(true)
    const bad = await sends.settle(message.id, went)
    setBusy(false)
    setError(bad)
  }
  async function retry() {
    if (!sends || busy) return
    setBusy(true)
    const bad = await sends.retry(message)
    setBusy(false)
    setError(bad)
  }
  async function remove() {
    if (!tools || busy) return
    setBusy(true)
    const bad = await tools.remove(message.id)
    setBusy(false)
    setAsking(false)
    if (bad) setError(bad)
  }
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      void save()
    }
    if (e.key === 'Escape') setEditing(false)
  }

  if (message.deleted === true) {
    return (
      <div className="msg msg-deleted" data-testid="entry" data-kind="chat" data-id={message.id}>
        <div className="msg-body">
          <div className="msg-gone sub" data-testid="deleted-line">
            {DELETED_LINE}
          </div>
          {children}
        </div>
      </div>
    )
  }
  return (
    <div className={`msg${message.mine ? ' mine' : ''}${inThread ? ' in-thread' : ''}`} data-testid="entry" data-kind="chat" data-id={message.id}>
      <span className={`avatar-sm${message.from && message.from.kind !== 'person' ? ' automated' : ''}`} data-from={message.from?.kind} aria-hidden="true">
        {message.from && message.from.kind !== 'person' ? <Glyph name="chat" size={12} /> : initials(name) || '?'}
      </span>
      <div className="msg-body">
        <div className="msg-head">
          <b>{name}</b>
          {/* A message of an outside chat from something that is not a person at the service says so: its own bot or service, not someone to write back to. */}
          {message.from && message.from.kind !== 'person' && (
            <span className="kindtag" data-testid="from-tag">
              {message.from.kind === 'bot' ? 'Bot' : 'Service'}
            </span>
          )}
          {at}
          {message.send === 'sending' && (
            <span className="sub send-state" data-testid="send-state" data-state="sending">
              Sending
            </span>
          )}
          {message.edited && (
            <span className="sub" data-testid="edited">
              edited
            </span>
          )}
          {message.alsoInChannel === true && !inThread && (
            <span className="sub" data-testid="also-in-channel">
              {ALSO_IN_CHANNEL}
            </span>
          )}
          {may && !editing && !asking && (may.edit || may.delete) && message.send === undefined && (
            <span className="msg-acts">
              {may.edit && (
                <button
                  type="button"
                  className="linkish"
                  onClick={() => {
                    setDraft(message.text)
                    setError(null)
                    setEditing(true)
                  }}
                  data-testid="msg-edit"
                >
                  Edit
                </button>
              )}
              {may.delete && (
                <button type="button" className="linkish" onClick={() => (setError(null), setAsking(true))} data-testid="msg-delete">
                  Delete
                </button>
              )}
            </span>
          )}
        </div>
        {editing ? (
          <form className="msg-edit" onSubmit={(e) => void save(e)}>
            <textarea value={draft} maxLength={CHAT_MAX} rows={2} onChange={(e) => setDraft(e.target.value)} onKeyDown={onKey} aria-label="Edit message" data-testid="msg-edit-input" autoFocus />
            <div className="msg-edit-bar">
              <button type="submit" className="btn primary" disabled={busy || draft.trim() === ''} data-testid="msg-edit-save">
                {busy ? 'Saving' : 'Save'}
              </button>
              <button type="button" className="btn" disabled={busy} onClick={() => setEditing(false)} data-testid="msg-edit-cancel">
                Cancel
              </button>
            </div>
          </form>
        ) : (
          <ChatText text={message.text} origin={tools?.origin ?? null} />
        )}
        {message.send === 'check' && sends && (
          <div className="send-check" data-testid="send-state" data-state="check">
            <p className="sub">
              <b>Check {sends.service}.</b> It did not say whether this went. It is not sent again by itself.
            </p>
            <div className="send-acts">
              <button type="button" className="btn" disabled={busy} onClick={() => void settle(true)} data-testid="send-went">
                It went
              </button>
              <button type="button" className="btn" disabled={busy} onClick={() => void settle(false)} data-testid="send-did-not">
                It did not
              </button>
            </div>
          </div>
        )}
        {message.send === 'failed' && sends && (
          <div className="send-failed" data-testid="send-state" data-state="failed">
            <p className="sub">
              <b>Did not send.</b> {message.sendNote ?? ''}
            </p>
            <div className="send-acts">
              <button type="button" className="btn primary" disabled={busy} onClick={() => void retry()} data-testid="send-retry">
                Send again
              </button>
              <button type="button" className="btn" disabled={busy} onClick={() => (setError(null), setAsking(true))} data-testid="send-discard">
                Discard
              </button>
            </div>
          </div>
        )}
        {asking && (
          <Ask
            question={message.send === 'failed' ? 'Discard this message? It was never sent.' : 'Delete this message for everyone?'}
            yes={message.send === 'failed' ? 'Discard' : 'Delete'}
            no="Keep it"
            danger
            busy={busy}
            onYes={() => void remove()}
            onNo={() => setAsking(false)}
          />
        )}
        {error && (
          <p className="cnotice error msg-error" role="alert" data-testid="msg-error">
            <span>{error}</span>
          </p>
        )}
        {tools?.thread && !editing && message.send === undefined && (message.readOnly !== true || tools.sends !== undefined) && (
          <div className="msg-foot">
            <button type="button" className="linkish msg-reply" onClick={() => tools.thread?.reply(message)} data-testid="msg-reply">
              Reply
            </button>
          </div>
        )}
        {children}
      </div>
    </div>
  )
}
