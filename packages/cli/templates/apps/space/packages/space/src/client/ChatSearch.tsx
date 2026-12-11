// Searching chat in the space: the words go to meet (GET /api/meet/search), which answers the messages of the conversations the person is in that hold every word, newest first, a page at a time, and says in its own
// words when what was typed is not enough. The space's box draws the hits as a group of its own ("Chat") beside the inbox's; a conversation's own search field draws the same rows for that conversation only.
// Nothing here is a rule of the space's: whether the words are enough, and which messages the person may read, are meet's.
import type { MeetMessage, MeetSearch } from '@space/workspace'
import { type MouseEvent, type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import type { ListedRow } from '../conversations'
import { ago } from './format'
import { Glyph } from './icons'
import { MEET, follow, meetPath } from './route'
import { getView } from './views'
import { snippetOf } from './threads'

/** Fewest letters a chat search is sent for: meet refuses fewer, and a page does not ask it to. */
export const CHAT_SEARCH_MIN = 3

/** What a chat search holds: the hits so far (newest first), whether more follow, whether older messages are still being indexed, and whether meet refused or could not answer (in its words). */
export interface ChatSearchState {
  query: string
  hits: MeetMessage[]
  more: boolean
  indexing: boolean
  searching: boolean
  loadingMore: boolean
  say: string | null
}

const EMPTY = (query: string): ChatSearchState => ({ query, hits: [], more: false, indexing: false, searching: true, loadingMore: false, say: null })

const SIGNED_OUT = 'Your sign-in may have ended. Reload the page to sign in again.'

/**
 * A search of chat as the person types: asked a moment after the typing stops (and not for fewer than three letters), the hits kept while the next words are searched for, and "Load more" asking for the page
 * before the oldest hit held. `conversationId` limits it to one conversation. Null when there is nothing to search for.
 */
export function useChatSearch(query: string, opts: { conversationId?: number; chatId?: string; enabled?: boolean } = {}): { state: ChatSearchState | null; more(): void } {
  const { conversationId, chatId, enabled = true } = opts
  const [state, setState] = useState<ChatSearchState | null>(null)
  const held = useRef<ChatSearchState | null>(null)
  held.current = state
  const q = query.trim()
  const off = !enabled || q.length < CHAT_SEARCH_MIN

  useEffect(() => {
    if (off) {
      setState(null)
      return
    }
    const ctl = new AbortController()
    setState((s) => ({ ...(s ?? EMPTY(q)), query: q, searching: true, say: null }))
    const timer = setTimeout(() => {
      void getView<MeetSearch>('meet/search', { q, ...(conversationId !== undefined && { conversation: String(conversationId) }), ...(chatId !== undefined && { chat: chatId }) }, ctl.signal).then((got) => {
        if (ctl.signal.aborted) return
        if (got.kind === 'value') setState({ query: q, hits: got.value.hits, more: got.value.more, indexing: got.value.indexing, searching: false, loadingMore: false, say: null })
        else setState({ ...EMPTY(q), searching: false, say: got.kind === 'said' ? got.say.text : SIGNED_OUT })
      })
    }, 300)
    return () => {
      clearTimeout(timer)
      ctl.abort()
    }
  }, [q, off, conversationId, chatId])

  const more = useCallback(() => {
    const now = held.current
    const oldest = now?.hits.at(-1)
    if (!now || !oldest || now.loadingMore || !now.more) return
    setState({ ...now, loadingMore: true })
    void getView<MeetSearch>('meet/search', { q: now.query, before: String(oldest.id), ...(conversationId !== undefined && { conversation: String(conversationId) }), ...(chatId !== undefined && { chat: chatId }) }).then((got) => {
      setState((s) => {
        if (!s || s.query !== now.query) return s
        if (got.kind !== 'value') return { ...s, loadingMore: false, say: got.kind === 'said' ? got.say.text : SIGNED_OUT }
        const have = new Set(s.hits.map((h) => h.id))
        return { ...s, hits: [...s.hits, ...got.value.hits.filter((h) => !have.has(h.id))], more: got.value.more, indexing: got.value.indexing, loadingMore: false, say: null }
      })
    })
  }, [conversationId])

  return { state, more }
}

// ── Naming a hit's conversation ───────────────────────────────────────────────────────────────────────────────────────────

/** Where a hit's conversation is in the page: what to call it, and its key (the address Meet opens it at). */
export interface ChatName {
  name: string
  key: string
  kind: 'channel' | 'direct'
}

/** The conversations of the list the page holds (Meet's), by meet's number for them: a channel by its name, a direct message by the other person's. */
export function chatNamesOf(rows: readonly ListedRow[]): ReadonlyMap<number, ChatName> {
  const names = new Map<number, ChatName>()
  for (const r of rows) {
    if (r.type === 'channel') names.set(r.conversationId, { name: `# ${r.name}`, key: r.key, kind: 'channel' })
    else if (r.type === 'person' && r.chat !== null) names.set(r.chat.conversationId, { name: r.name, key: r.key, kind: 'direct' })
  }
  return names
}

/** The address a hit opens: its conversation, and its thread when it answers a message. */
export const hitPath = (key: string, hit: MeetMessage): string => `${meetPath(key)}${hit.replyTo === undefined ? '' : `?thread=${hit.replyTo}`}`

// ── The rows ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

function Snippet({ text, words }: { text: string; words: string }) {
  return (
    <>
      {snippetOf(text, words).map((run, i) => (run.hit ? <mark key={i}>{run.text}</mark> : <span key={i}>{run.text}</span>))}
    </>
  )
}

/** One hit: the conversation it is in (when `named`), who wrote it, the line it matched in and when. */
export function ChatHit({ hit, words, name, now, href, onOpen }: { hit: MeetMessage; words: string; name: string | null; now: number; href: string; onOpen(e: MouseEvent<HTMLAnchorElement>): void }) {
  const channel = name?.startsWith('# ') === true
  return (
    <li>
      <a className="row chat-hit" href={href} onClick={onOpen} data-testid="chat-hit" data-id={hit.id} data-conversation={hit.conversationId} {...(hit.replyTo !== undefined && { 'data-reply': hit.replyTo })}>
        <span className={`avatar-lg${channel ? ' channel' : ''}`} aria-hidden="true">
          <Glyph name={channel ? 'hash' : 'chat'} size={14} />
        </span>
        <span className="row-main">
          <span className="row-top">
            <span className="row-title" data-testid="chat-hit-where">
              {name ?? (hit.mine ? 'You' : hit.authorName)}
            </span>
            <time className="sub when" dateTime={new Date(hit.at).toISOString()}>
              {ago(now, hit.at)}
            </time>
          </span>
          {name !== null && (
            <span className="sub clamp" data-testid="chat-hit-author">
              {hit.mine ? 'You' : hit.authorName}
              {hit.replyTo !== undefined ? ', in a thread' : ''}
            </span>
          )}
          {name === null && hit.replyTo !== undefined && <span className="sub clamp">In a thread</span>}
          <span className="row-sub" data-testid="chat-hit-text">
            <span className="sub">
              <Snippet text={hit.text} words={words} />
            </span>
          </span>
        </span>
      </a>
    </li>
  )
}

/** The hits, the words meet refused with, the note that older messages are still being indexed, and Load more. `open` says where a hit goes. */
export function ChatHits({ search, now, nameOf, open, onMore }: { search: ChatSearchState; now: number; nameOf(hit: MeetMessage): string | null; open(hit: MeetMessage): { href: string; onOpen(e: MouseEvent<HTMLAnchorElement>): void }; onMore(): void }): ReactNode {
  return (
    <>
      {search.say !== null && (
        <p className="notice unreachable" role="status" data-testid="chat-say">
          <Glyph name="warn" size={13} />
          <span>{search.say}</span>
        </p>
      )}
      {search.say === null && !search.searching && search.hits.length === 0 && (
        <p className="empty-line sub" data-testid="chat-none">
          No messages match “{search.query}”.
        </p>
      )}
      {search.say === null && search.searching && search.hits.length === 0 && (
        <p className="empty-line sub" role="status" data-testid="chat-searching">
          Searching
        </p>
      )}
      {search.hits.length > 0 && (
        <ul className="rows" data-testid="chat-hits">
          {search.hits.map((h) => {
            const where = open(h)
            return <ChatHit key={h.id} hit={h} words={search.query} name={nameOf(h)} now={now} href={where.href} onOpen={where.onOpen} />
          })}
        </ul>
      )}
      {search.indexing && (
        <p className="sub chat-indexing" role="status" data-testid="chat-indexing">
          Still indexing older messages; newer ones are here.
        </p>
      )}
      {search.more && (
        <div className="load-older">
          <button type="button" className="btn" onClick={onMore} disabled={search.loadingMore} data-testid="chat-more">
            {search.loadingMore ? 'Loading' : 'Load more'}
          </button>
        </div>
      )}
    </>
  )
}

/** The "Chat" group of the space's search results. */
export function ChatResults({ search, names, now, go, onMore }: { search: ChatSearchState; names: ReadonlyMap<number, ChatName>; now: number; go(path: string): void; onMore(): void }) {
  return (
    <section aria-labelledby="src-chat" data-testid="chat-results">
      <h2 id="src-chat" className="source">
        Chat <span className="sub">{search.say === null && !search.searching ? `${search.hits.length}${search.more ? '+' : ''} found` : ''}</span>
      </h2>
      <ChatHits
        search={search}
        now={now}
        nameOf={(h) => names.get(h.conversationId)?.name ?? 'A conversation'}
        open={(h) => {
          const key = names.get(h.conversationId)?.key
          const href = key === undefined ? MEET : hitPath(key, h)
          return { href, onOpen: (e) => follow(e, href, go) }
        }}
        onMore={onMore}
      />
    </section>
  )
}

/** A search field for one conversation, under its header: the same rows, for its messages only. A hit is opened where it is (`onOpen`). */
export function ConversationSearch({ conversationId, now, onClose, onOpen }: { conversationId: number; now: number; onClose(): void; onOpen(hit: MeetMessage): void }) {
  const [query, setQuery] = useState('')
  const { state, more } = useChatSearch(query, { conversationId })
  const note = query.trim() !== '' && state === null
  return (
    <div className="convo-search" data-testid="convo-search">
      <form className="search" role="search" onSubmit={(e) => e.preventDefault()}>
        <Glyph name="search" size={13} />
        <input
          type="search"
          name="q"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search this conversation"
          aria-label="Search this conversation"
          autoComplete="off"
          enterKeyHint="search"
          autoFocus
          onKeyDown={(e) => {
            if (e.key === 'Escape') onClose()
          }}
          data-testid="convo-search-input"
        />
        <button type="button" className="clear" aria-label="Close the search" onClick={onClose} data-testid="convo-search-close">
          <Glyph name="x" size={12} />
        </button>
      </form>
      {note && (
        <p className="sub convo-search-note" data-testid="convo-search-note">
          Type at least {CHAT_SEARCH_MIN} letters to search.
        </p>
      )}
      {state && (
        <div className="convo-search-results" data-testid="convo-search-results">
          <ChatHits
            search={state}
            now={now}
            nameOf={() => null}
            open={(h) => ({
              href: '#',
              onOpen: (e) => {
                e.preventDefault()
                onOpen(h)
              },
            })}
            onMore={more}
          />
        </div>
      )}
    </div>
  )
}
