// The drafts waiting above the composer of a connected conversation (or of one of its threads): words Claude wrote for the person to send, change or discard. A draft is not a message and has gone
// nowhere; it is sent only when the person presses Send (once per press: the key is the press's, kept through a refusal and an answer the page could not read, so a second press is the same send or a
// refusal, never a second message). A draft Claude changed since the person read it is refused, with its new words read again, and what the person typed over the old version is NOT sent.
import type { MeetChatDraft, MeetPosted } from '@space/workspace'
import { useEffect, useRef, useState } from 'react'
import { mintKey } from './compose'
import { Glyph } from './icons'
import { useFresh } from './liveHub'
import { type Said, postView, useView } from './views'

const WORDS_MAX = 4000

function DraftRow({ draft, service, onSent, onChanged }: { draft: MeetChatDraft; service: string; onSent(): void; onChanged(): void }) {
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(draft.text)
  const [busy, setBusy] = useState(false)
  const [say, setSay] = useState<Said | null>(null)
  // One key for the press: kept through a refusal and an answer the page could not read, and minted again only once the draft has changed (a new version is a new send).
  const key = useRef({ revision: draft.revision, value: mintKey() })
  if (key.current.revision !== draft.revision) key.current = { revision: draft.revision, value: mintKey() }
  useEffect(() => {
    if (!editing) setText(draft.text)
  }, [draft.text, editing])

  async function run<T>(call: () => Promise<{ ok: true; value: T } | { ok: false; say: Said }>, after: (value: T) => void) {
    if (busy) return
    setBusy(true)
    setSay(null)
    const got = await call()
    setBusy(false)
    if (!got.ok) {
      setSay(got.say)
      // A refusal for a draft that changed or went: what is shown is read again.
      onChanged()
      return
    }
    after(got.value)
  }
  const send = () => run(() => postView<MeetPosted>('meet/draft-send', { key: key.current.value, draftId: draft.id, revision: draft.revision }), () => onSent())
  const save = () =>
    run(
      () => postView<MeetChatDraft>('meet/draft-change', { draftId: draft.id, revision: draft.revision, text }),
      () => {
        setEditing(false)
        onChanged()
      },
    )
  const discard = () => run(() => postView<{ conversationId: number; draftId: number }>('meet/draft-discard', { draftId: draft.id }), () => onChanged())

  return (
    <div className="chat-draft" data-testid="chat-draft" data-id={draft.id} data-by={draft.changedBy}>
      <div className="chat-draft-head">
        <Glyph name="mail" size={12} />
        <b>{draft.changedBy === 'claude' ? 'Claude wrote a draft' : 'Your draft'}</b>
        <span className="sub">
          {draft.threadId === null ? 'Not sent.' : 'A reply in a thread. Not sent.'} It goes to {service}, as you, when you press Send.
        </span>
      </div>
      {editing ? (
        <textarea value={text} rows={3} maxLength={WORDS_MAX} onChange={(e) => setText(e.target.value)} aria-label="Change the draft" data-testid="chat-draft-input" />
      ) : (
        <div className="chat-draft-text" data-testid="chat-draft-text">
          {draft.text}
        </div>
      )}
      {say && (
        <p className={`cnotice ${say.tone === 'bad' ? 'error' : 'warn'}`} role="alert" data-testid="chat-draft-say">
          <span>{say.text}</span>
        </p>
      )}
      <div className="chat-draft-bar">
        {editing ? (
          <>
            <button type="button" className="btn primary" disabled={busy || text.trim() === ''} onClick={() => void save()} data-testid="chat-draft-save">
              Save
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => {
                setEditing(false)
                setText(draft.text)
              }}
              data-testid="chat-draft-cancel"
            >
              Cancel
            </button>
          </>
        ) : (
          <>
            <button type="button" className="btn primary" disabled={busy} onClick={() => void send()} data-testid="chat-draft-send">
              {busy ? 'Sending' : 'Send'}
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => setEditing(true)} data-testid="chat-draft-edit">
              Change
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => void discard()} data-testid="chat-draft-discard">
              Discard
            </button>
          </>
        )}
      </div>
    </div>
  )
}

/** The drafts waiting in one connected conversation, above its composer; nothing at all where there are none (and for anyone but the person the chat listens as, meet has none to give). */
export function ChatDrafts({ conversationId, service, readOf, onSent }: { conversationId: number; service: string; /** The conversation as it was last read: the drafts are read again whenever it is. */ readOf: object; onSent(): void }) {
  const { state, reload, follow } = useView<MeetChatDraft[]>('meet/chat-drafts', { conversation: String(conversationId) })
  useFresh(['chat'], follow)
  const first = useRef(true)
  // biome-ignore lint/correctness/useExhaustiveDependencies: read again when the conversation was (the first run is the view's own read).
  useEffect(() => {
    if (first.current) first.current = false
    else follow()
  }, [readOf])
  if (state.kind !== 'value' || state.value.length === 0) return null
  return (
    <div className="chat-drafts" data-testid="chat-drafts" aria-label="Drafts waiting to be sent">
      {state.value.map((d) => (
        <DraftRow
          key={d.id}
          draft={d}
          service={service}
          onSent={() => {
            reload()
            onSent()
          }}
          onChanged={reload}
        />
      ))}
    </div>
  )
}
