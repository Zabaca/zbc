// What hangs under a message that has replies: its newest two, "N more replies" to open the whole thread out where it is, and for a reply whose first message the page does not hold, a stub line in
// place of that message. The rows themselves are the conversation's (`row`), so a reply is drawn, edited and answered as any message is.
import type { ReactNode } from 'react'
import type { ChatMessage } from '../history'
import type { ThreadTools } from './ChatMessage'
import { type ThreadInfo, hiddenReplies, moreReplies, shownReplies, SHOWN_REPLIES } from './threads'

/** The one line over replies whose first message is not on the page. */
export const EARLIER_MESSAGE = 'In reply to an earlier message'

export function ThreadReplies({ thread, tools, row }: { thread: ThreadInfo; tools: ThreadTools; row(m: ChatMessage): ReactNode }) {
  const shown = shownReplies(thread)
  const hidden = hiddenReplies(thread)
  // An orphan thread has no count to say: its only way to the rest is to read the thread (which brings the first message with it).
  const opensOut = !thread.expanded && (thread.orphan || hidden > 0)
  const first = thread.orphan ? (thread.expanded ? thread.root : null) : null
  return (
    <div className={`thread${thread.orphan ? ' orphan' : ''}`} data-testid="thread" data-root={thread.rootId}>
      {thread.orphan && !first && (
        <div className="thread-stub sub" data-testid="thread-stub">
          {EARLIER_MESSAGE}
        </div>
      )}
      {first && <div className="thread-first">{row(first)}</div>}
      {opensOut && (
        <button type="button" className="linkish thread-more" onClick={() => tools.show(thread.rootId, thread.conversationId)} data-testid="thread-more">
          {thread.orphan ? 'Show the whole thread' : moreReplies(hidden)}
        </button>
      )}
      {thread.loading && (
        <div className="sub thread-note" role="status" data-testid="thread-loading">
          Reading the thread
        </div>
      )}
      {thread.error !== null && (
        <p className="cnotice error thread-error" role="alert" data-testid="thread-error">
          <span>{thread.error}</span>
        </p>
      )}
      {shown.map((m) => (
        <div key={m.id} className="thread-reply">
          {row(m)}
        </div>
      ))}
      {thread.expanded && !thread.loading && (shown.length > SHOWN_REPLIES || thread.orphan) && (
        <button type="button" className="linkish thread-fewer" onClick={() => tools.hide(thread.rootId)} data-testid="thread-fewer">
          Show fewer replies
        </button>
      )}
    </div>
  )
}
