// One open conversation: its header and members, the messages (with the "New" line, edit and delete of your own),
// and the box to write in. Messages are text: every one is rendered as text nodes, and a link is an <a> only for an
// address the in-call chat's rule accepts (call/chat.ts), opened in a new tab with rel="noopener noreferrer nofollow".

import { type FormEvent, type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { CHAT_MAX } from '../../model'
import type { ConversationView, PersonView, WMessage } from '../../workspace-model'
import { ApiError } from '../api'
import { formatTime } from '../call/chat'
import { Icon } from '../ui'
import type { WorkspaceApi } from './api'
import { siteOrigin } from '../site'
import { messageParts } from './links'
import { useSite } from '../site'
import { type ThreadView, type WState, conversationName, conversationRows, firstNewId, otherPerson, personTag } from './store'

const errorText = (e: unknown, fallback: string) => (e instanceof ApiError ? e.message : fallback)

function Text({ text }: { text: string }) {
  return (
    <p className="msg-text">
      {messageParts(text, siteOrigin()).map((part, i) =>
        part.kind === 'link' ? (
          <a key={i} href={part.href} target="_blank" rel="noopener noreferrer nofollow" data-testid={part.label === 'Join call' ? 'join-call' : undefined}>
            {part.label}
          </a>
        ) : (
          <span key={i}>{part.text}</span>
        ),
      )}
    </p>
  )
}

function NewLine() {
  return (
    <div className="ws-new" data-testid="new-line" role="separator" aria-label="New messages">
      <span>New</span>
    </div>
  )
}

function MessageRow({
  m,
  mine,
  canDeleteAny,
  onEdit,
  onDelete,
  onReply,
  note,
}: {
  m: WMessage
  mine: boolean
  canDeleteAny: boolean
  onEdit: (id: number, text: string) => Promise<string | null>
  onDelete: (id: number) => Promise<string | null>
  /** Press "Reply" under it: the composer answers this message's thread. Absent for a message nobody answers (the Phone's). */
  onReply?: (m: WMessage) => void
  /** A line under the name: where a reply drawn in the conversation also lives. */
  note?: string
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(m.text)
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function save(e?: FormEvent) {
    e?.preventDefault()
    const bad = await onEdit(m.id, draft)
    if (bad) setError(bad)
    else {
      setEditing(false)
      setError(null)
    }
  }
  // A first message deleted while it still held replies keeps its line, so the replies have what they answer; none of its words, name or actions are shown.
  if (m.deleted)
    return (
      <div className="msg ws-msg ws-msg-deleted" data-testid="ws-message" data-id={m.id} data-deleted="true">
        <p className="msg-text">Message deleted</p>
      </div>
    )
  return (
    <div className={`msg ws-msg ${mine ? 'msg-self' : ''}`} data-testid="ws-message" data-id={m.id} data-mine={mine}>
      <div className="msg-head">
        <strong className="msg-name">{m.name}</strong>
        <time dateTime={new Date(m.at).toISOString()}>{formatTime(m.at)}</time>
        {m.editedAt !== null && <span className="ws-edited">edited</span>}
        {m.phone?.kind !== 'emergency' && (mine || canDeleteAny || m.phone !== undefined) && !editing && !confirming && (
          <span className="ws-msg-actions">
            {mine && m.phone === undefined && (
              <button type="button" className="ws-link-btn" onClick={() => (setDraft(m.text), setEditing(true))} data-testid="msg-edit">
                Edit
              </button>
            )}
            <button type="button" className="ws-link-btn" onClick={() => setConfirming(true)} data-testid="msg-delete">
              Delete
            </button>
          </span>
        )}
      </div>
      {editing ? (
        <form className="ws-edit" onSubmit={(e) => void save(e)}>
          <textarea
            value={draft}
            maxLength={CHAT_MAX}
            rows={2}
            onChange={(e) => setDraft(e.target.value)}
            aria-label="Edit message"
            data-testid="msg-edit-input"
            autoFocus
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void save()
              }
              if (e.key === 'Escape') setEditing(false)
            }}
          />
          <div className="row">
            <button type="submit" className="btn btn-small btn-primary" disabled={draft.trim() === ''} data-testid="msg-edit-save">
              Save
            </button>
            <button type="button" className="btn btn-small" onClick={() => setEditing(false)}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <Text text={m.text} />
      )}
      {note && (
        <p className="ws-also" data-testid="also-in-room">
          {note}
        </p>
      )}
      {onReply && m.phone === undefined && !editing && !confirming && (
        <div className="ws-msg-foot">
          <button type="button" className="ws-link-btn ws-reply-btn" onClick={() => onReply(m)} data-testid="msg-reply">
            Reply
          </button>
        </div>
      )}
      {confirming && (
        <div className="call-row-confirm" role="alertdialog" aria-label="Delete message">
          <span>{m.phone?.kind === 'voicemail' ? 'Delete this voicemail for everyone? Its recording is deleted too.' : 'Delete this message for everyone?'}</span>
          <button
            type="button"
            className="btn btn-small btn-danger"
            data-testid="msg-delete-yes"
            onClick={async () => {
              const bad = await onDelete(m.id)
              if (bad) setError(bad)
              setConfirming(false)
            }}
          >
            Delete
          </button>
          <button type="button" className="btn btn-small" onClick={() => setConfirming(false)}>
            Keep it
          </button>
        </div>
      )}
      {error && (
        <p className="notice notice-error" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}

function Composer({
  conv,
  onSend,
  label,
  replying,
  onCancelReply,
}: {
  conv: number
  onSend: (text: string) => Promise<string | null>
  label: string
  /** The message the next send answers (its thread), or null for a message of the conversation. */
  replying: WMessage | null
  onCancelReply: () => void
}) {
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  // Each conversation keeps its own half-written message while it is open; changing conversation starts clean.
  useEffect(() => {
    setDraft('')
    setError(null)
  }, [conv])
  // Pressing "Reply" puts the cursor in the box.
  useEffect(() => {
    if (replying) input.current?.focus()
  }, [replying?.id])

  async function submit(e?: FormEvent) {
    e?.preventDefault()
    const text = draft.trim()
    if (!text || sending) return
    setSending(true)
    // The draft is kept until the workspace has taken the message, so a refusal (too fast, too long) loses nothing.
    const bad = await onSend(text)
    if (bad) setError(bad)
    else {
      setDraft('')
      setError(null)
    }
    setSending(false)
    input.current?.focus()
  }
  return (
    <div className="ws-composer">
      {error && (
        <p className="chat-error" role="alert" data-testid="ws-error">
          {error}
        </p>
      )}
      {replying && (
        <div className="ws-replying" data-testid="replying">
          <span>
            Replying to <strong>{replying.name}</strong>
          </span>
          <button type="button" className="ws-link-btn" onClick={onCancelReply} data-testid="reply-cancel">
            Cancel
          </button>
        </div>
      )}
      <form className="chat-form" onSubmit={(e) => void submit(e)}>
        <textarea
          ref={input}
          value={draft}
          rows={2}
          maxLength={CHAT_MAX}
          placeholder={replying ? `Reply to ${replying.name}` : `Message ${label}`}
          aria-label="Message"
          data-testid="ws-input"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              void submit()
            }
            if (e.key === 'Escape' && replying) onCancelReply()
          }}
        />
        <button type="submit" className="btn btn-primary" disabled={sending || draft.trim() === ''} data-testid="ws-send">
          <Icon name="send" />
          <span>Send</span>
        </button>
      </form>
    </div>
  )
}

/** How many of a thread's newest replies are drawn before its "N more replies". */
export const REPLIES_SHOWN = 2

/**
 * A thread drawn one level in under its first message: the newest replies, and above them "N more replies" for the
 * older ones, which reads the whole thread and then shows it. `all` draws every reply held (the thread was opened, or
 * its first message is older than the history, so there is no count to hold back against).
 */
function ThreadBlock({
  thread,
  all,
  busy,
  newId,
  draw,
  onMore,
  onFewer,
}: {
  thread: ThreadView
  all: boolean
  busy: boolean
  newId: number | null
  draw: (m: WMessage) => ReactNode
  onMore: (root: number) => void
  /** Absent where the thread cannot be folded again (the replies of a first message older than the history). */
  onFewer?: (root: number) => void
}) {
  const shown = all ? thread.replies : thread.replies.slice(-REPLIES_SHOWN)
  const hidden = Math.max(0, thread.total - shown.length)
  return (
    <div className="ws-thread" data-testid="thread" data-root={thread.rootId}>
      {hidden > 0 && (
        <button type="button" className="ws-link-btn ws-more" onClick={() => onMore(thread.rootId)} disabled={busy} data-testid="more-replies">
          {hidden} more {hidden === 1 ? 'reply' : 'replies'}
        </button>
      )}
      {hidden === 0 && onFewer && all && thread.replies.length > REPLIES_SHOWN && (
        <button type="button" className="ws-link-btn ws-more" onClick={() => onFewer(thread.rootId)} data-testid="fewer-replies">
          Show fewer replies
        </button>
      )}
      {shown.map((r) => (
        <div key={r.id} className="ws-reply" data-testid="ws-reply" data-id={r.id}>
          {r.id === newId && !r.alsoInRoom && <NewLine />}
          {draw(r)}
        </div>
      ))}
    </div>
  )
}

function MembersPanel({ s, conv, onClose, onMessage }: { s: WState; conv: ConversationView; onClose: () => void; onMessage: (person: string) => void }) {
  const { company } = useSite()
  const me = s.me
  const members = conv.members.map((id) => s.people[id]).filter((p): p is PersonView => Boolean(p))
  return (
    <aside className="ws-members" aria-label="People in this channel" data-testid="members">
      <header className="ws-members-head">
        <h3>People ({members.length})</h3>
        <button type="button" className="ws-icon-btn" onClick={onClose} aria-label="Close">
          <Icon name="close" />
        </button>
      </header>
      <ul className="ws-people">
        {members.map((p) => (
          <li key={p.id} data-testid="member" data-person={p.id}>
            <div className="ws-person ws-person-static">
              <span className="ws-avatar">{p.name.charAt(0).toUpperCase()}</span>
              <span className="ws-person-name">
                {p.name}
                {p.id === me?.id ? ' (you)' : ''}
                {p.email && <small>{p.email}</small>}
              </span>
              <span className="ws-tag">{personTag(p, company)}</span>
            </div>
            {p.id !== me?.id && (
              <div className="ws-person-actions">
                <button type="button" className="btn btn-small" onClick={() => onMessage(p.id)} data-testid="member-message">
                  Message
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </aside>
  )
}

export function ConversationPane({
  s,
  conv,
  api,
  openedAt,
  onBack,
  onSend,
  onEdit,
  onDelete,
  onThread,
  onOlder,
  onMessage,
  onChanged,
}: {
  s: WState
  conv: ConversationView
  api: WorkspaceApi
  /** Where this conversation's read position and newest message stood when it was opened: the "New" line's place. */
  openedAt: { read: number; last: number }
  onBack: () => void
  /** `replyTo` is the first message of the thread the text answers. */
  onSend: (text: string, replyTo?: number) => Promise<string | null>
  onEdit: (id: number, text: string) => Promise<string | null>
  onDelete: (id: number) => Promise<string | null>
  /** Read a thread whole, into the state: null when it was, else what to tell the person. */
  onThread: (conv: number, message: number) => Promise<string | null>
  onOlder: () => Promise<void>
  onMessage: (person: string) => void
  onChanged: () => void
}) {
  const me = s.me
  const { company } = useSite()
  const [panel, setPanel] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const messages = s.messages[conv.id] ?? []
  const loaded = s.loaded[conv.id] === true
  const list = useRef<HTMLOListElement>(null)
  const pinned = useRef(true)
  const settled = useRef<number | null>(null)
  const name = conversationName(s, conv)
  // A deleted line holds no words, so it is never where the "New" line goes.
  const newId = firstNewId(
    messages.filter((m) => !m.deleted),
    me?.id,
    openedAt.read,
    openedAt.last,
  )
  const isChannel = conv.kind === 'channel'
  const other = otherPerson(s, conv)
  const held = s.threads[conv.id]
  const rows = useMemo(() => conversationRows(messages, held), [messages, held])
  /** The message the composer answers, and the threads opened whole (by their first message's id) or being read. */
  const [replying, setReplying] = useState<WMessage | null>(null)
  const [opened, setOpened] = useState<Record<number, boolean>>({})
  const [reading, setReading] = useState<Record<number, boolean>>({})

  // Opening: show the "New" line if there is one, else the newest. After that, follow new messages only while at the bottom.
  useLayoutEffect(() => {
    const el = list.current
    if (!el || !loaded) return
    if (settled.current !== conv.id) {
      settled.current = conv.id
      const line = el.querySelector('[data-testid=new-line]')
      if (line) line.scrollIntoView({ block: 'center' })
      else el.scrollTop = el.scrollHeight
      pinned.current = !line
      return
    }
    if (pinned.current) el.scrollTop = el.scrollHeight
  }, [messages, loaded, conv.id])

  useEffect(() => {
    setPanel(false)
    setError(null)
    setReplying(null)
    setOpened({})
    setReading({})
  }, [conv.id])

  /** Read a thread whole and show every reply of it: "N more replies", and the line over replies whose first message is older than the history. */
  async function openThread(root: number) {
    setReading((r) => ({ ...r, [root]: true }))
    const bad = await onThread(conv.id, root)
    setReading((r) => ({ ...r, [root]: false }))
    if (bad) setError(bad)
    else {
      setError(null)
      setOpened((o) => ({ ...o, [root]: true }))
    }
  }

  /** A send answers the thread of the message being replied to (a reply to a reply goes to the same first message), and leaves reply mode once it is taken. */
  async function send(text: string): Promise<string | null> {
    const bad = await onSend(text, replying ? (replying.replyTo ?? replying.id) : undefined)
    if (!bad) setReplying(null)
    return bad
  }

  const draw = (m: WMessage, note?: string) => (
    <MessageRow m={m} mine={m.person === me?.id} canDeleteAny={me?.owner === true} onEdit={onEdit} onDelete={onDelete} onReply={setReplying} note={note} />
  )

  async function act(fn: () => Promise<unknown>) {
    setError(null)
    try {
      await fn()
      onChanged()
    } catch (e) {
      setError(errorText(e, 'That did not work.'))
    }
  }

  return (
    <section className="ws-conv" aria-label={name} data-testid="conversation" data-conv={conv.id}>
      <header className="ws-conv-head">
        <button type="button" className="ws-icon-btn ws-back" onClick={onBack} aria-label="Back to conversations" data-testid="back">
          <Icon name="back" />
        </button>
        <div className="ws-conv-title">
          <h2 data-testid="conv-name">
            <Icon name={isChannel ? (conv.privacy === 'private' ? 'lock' : 'hash') : 'chat'} />
            <span>{name}</span>
          </h2>
          <p className="fine">
            {isChannel ? `${conv.privacy === 'private' ? 'Private' : 'Open'} channel` : other ? `Direct message \u00b7 ${personTag(other, company)}` : 'Direct message'}
          </p>
        </div>
        <div className="ws-conv-actions">
          <button type="button" className="btn btn-small" onClick={() => void act(() => api.huddle(conv.id))} data-testid="start-huddle">
            <Icon name="cam" />
            <span>Start huddle</span>
          </button>
          {isChannel && (
            <button type="button" className="btn btn-small" onClick={() => setPanel((p) => !p)} aria-pressed={panel} data-testid="members-toggle">
              <Icon name="users" />
              <span>{conv.members.length}</span>
            </button>
          )}
        </div>
      </header>
      {error && (
        <p className="notice notice-error" role="alert">
          {error}
        </p>
      )}
      <div className="ws-conv-body">
        <div className="ws-log">
          {!loaded ? (
            <p className="chat-empty">Loading</p>
          ) : (
            <ol
              ref={list}
              className="messages ws-messages"
              data-testid="ws-messages"
              onScroll={(e) => {
                const el = e.currentTarget
                pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
              }}
            >
              {s.more[conv.id] && (
                <li className="ws-older">
                  <button type="button" className="btn btn-small" onClick={() => void onOlder()} data-testid="older">
                    Show older messages
                  </button>
                </li>
              )}
              {messages.length === 0 && (
                <li className="chat-empty" data-testid="ws-empty">
                  {isChannel ? 'No messages yet. Say hello.' : `This is the start of your conversation with ${name}.`}
                </li>
              )}
              {rows.map(({ key, line, also, thread }) => (
                <li key={key} className="ws-row" data-testid="ws-row">
                  {line && line.id === newId && <NewLine />}
                  {line && draw(line, also ? `also sent to the ${isChannel ? 'channel' : 'conversation'}` : undefined)}
                  {line === null && thread && (
                    <div className="ws-stub">
                      {thread.root ? (
                        <span data-testid="earlier-message">In reply to an earlier message</span>
                      ) : (
                        <button type="button" className="ws-link-btn" onClick={() => void openThread(thread.rootId)} disabled={reading[thread.rootId] === true} data-testid="earlier-message">
                          In reply to an earlier message
                        </button>
                      )}
                    </div>
                  )}
                  {line === null && thread?.root && <div className="ws-earlier">{draw(thread.root)}</div>}
                  {thread && (
                    <ThreadBlock
                      thread={thread}
                      all={line === null || opened[thread.rootId] === true}
                      busy={reading[thread.rootId] === true}
                      newId={newId}
                      draw={draw}
                      onMore={(root) => void openThread(root)}
                      onFewer={line === null ? undefined : (root) => setOpened((o) => ({ ...o, [root]: false }))}
                    />
                  )}
                </li>
              ))}
            </ol>
          )}
          <Composer conv={conv.id} onSend={send} label={isChannel ? `#${name}` : name} replying={replying} onCancelReply={() => setReplying(null)} />
        </div>
        {panel && isChannel && <MembersPanel s={s} conv={conv} onClose={() => setPanel(false)} onMessage={onMessage} />}
      </div>
    </section>
  )
}
