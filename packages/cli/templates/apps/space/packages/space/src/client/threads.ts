// Threads in a conversation, as plain functions: which messages are drawn in the line of the conversation and which under the message they answer, and what a thread shows of itself.
// No React and no I/O, so the rules are checked on literal messages (test/threads-dom.test.tsx draws the same functions on screen).
//
// Meet stores a reply under the FIRST message of its thread (a reply to a reply is stored under the same one), so a thread is one level deep: a first message and its replies, oldest first. The newest page of a
// conversation holds every reply of a first message it holds (a reply is newer than what it answers, and a page is the newest run), so the replies a first message has on the page are all of them, and the count
// meet gave it is only a floor that a live reply has passed. A reply whose first message is NOT on the page is drawn once, under a line saying so.
import type { MeetMessage } from '@space/workspace'
import type { ChatMessage, Entry } from '../history'

/** How many of a thread's newest replies are drawn under its first message before "N more replies". */
export const SHOWN_REPLIES = 2

/** A message as the page holds it, from what meet answers for a thread (the thread is read straight from meet, as it is: conversation.ts makes the same of a history page). */
export const chatMessageOf = (m: MeetMessage): ChatMessage => ({
  id: m.id,
  conversationId: m.conversationId,
  authorName: m.authorName,
  mine: m.mine,
  at: m.at,
  text: m.text,
  edited: m.editedAt !== null,
  ...(m.huddle === undefined ? {} : { huddle: m.huddle }),
  ...(m.may === undefined ? {} : { may: m.may }),
  ...(m.replyTo === undefined ? {} : { replyTo: m.replyTo }),
  ...(m.replyCount === undefined ? {} : { replyCount: m.replyCount }),
  ...(m.alsoInChannel === true ? { alsoInChannel: true as const } : {}),
  ...(m.deleted === true ? { deleted: true as const } : {}),
})

/** A thread the person opened out in full: being read, read (with its first message, which the page may not hold), or not read (and why). */
export type OpenThread = { state: 'loading' } | { state: 'ready'; root: ChatMessage | null; replies: ChatMessage[] } | { state: 'failed'; message: string }

/** What one first message (or the stub of one the page does not hold) draws under it. */
export interface ThreadInfo {
  rootId: number
  conversationId: number
  /** Every reply known, oldest first. */
  replies: ChatMessage[]
  /** How many replies the thread holds: never fewer than are known. */
  total: number
  /** The whole thread is drawn, not its newest few. */
  expanded: boolean
  /** The first message is not on the page: the replies are drawn under "In reply to an earlier message" and nothing else of it. */
  orphan: boolean
  /** The first message of an orphan thread once the thread was read; null before. */
  root: ChatMessage | null
  loading: boolean
  error: string | null
}

const byId = (a: ChatMessage, b: ChatMessage): number => a.id - b.id

/**
 * The entries of the conversation as its line draws them, and each thread under the entry it hangs from (by the entry's key). A reply is drawn under its first message and not in the line, unless it
 * was also sent to the channel (then in both places). A reply whose first message the page does not hold is drawn in the line ONCE for its thread, as a stub with the replies the page has.
 */
export function layoutThreads(entries: readonly Entry[], open: ReadonlyMap<number, OpenThread> = new Map()): { entries: Entry[]; infos: Map<string, ThreadInfo> } {
  const held = new Set<number>()
  const repliesOf = new Map<number, Map<number, ChatMessage>>()
  const add = (rootId: number, m: ChatMessage) => {
    const into = repliesOf.get(rootId) ?? new Map<number, ChatMessage>()
    into.set(m.id, m)
    repliesOf.set(rootId, into)
  }
  // What the thread call brought first, then what the page holds over it: the page's copy is the one an edit or a delete has just changed.
  for (const [rootId, t] of open) if (t.state === 'ready') for (const r of t.replies) add(rootId, r)
  for (const e of entries) {
    if (e.kind !== 'chat') continue
    held.add(e.message.id)
    if (e.message.replyTo !== undefined) add(e.message.replyTo, e.message)
  }
  const repliesFor = (rootId: number): ChatMessage[] => [...(repliesOf.get(rootId)?.values() ?? [])].sort(byId)

  const out: Entry[] = []
  const infos = new Map<string, ThreadInfo>()
  const carried = new Set<number>()
  for (const e of entries) {
    if (e.kind !== 'chat') {
      out.push(e)
      continue
    }
    const m = e.message
    if (m.replyTo === undefined) {
      out.push(e)
      const replies = repliesFor(m.id)
      if (replies.length === 0 && (m.replyCount ?? 0) === 0) continue
      const t = open.get(m.id)
      infos.set(e.key, {
        rootId: m.id,
        conversationId: m.conversationId,
        replies,
        total: Math.max(m.replyCount ?? 0, replies.length),
        expanded: t !== undefined && t.state !== 'failed',
        orphan: false,
        root: null,
        loading: t?.state === 'loading',
        error: t?.state === 'failed' ? t.message : null,
      })
      continue
    }
    if (m.alsoInChannel === true) {
      out.push(e)
      continue
    }
    if (held.has(m.replyTo)) continue
    if (carried.has(m.replyTo)) continue
    carried.add(m.replyTo)
    out.push(e)
    const t = open.get(m.replyTo)
    const replies = repliesFor(m.replyTo)
    infos.set(e.key, {
      rootId: m.replyTo,
      conversationId: m.conversationId,
      replies,
      total: replies.length,
      expanded: t !== undefined && t.state !== 'failed',
      orphan: true,
      root: t?.state === 'ready' ? t.root : null,
      loading: t?.state === 'loading',
      error: t?.state === 'failed' ? t.message : null,
    })
  }
  return { entries: out, infos }
}

/** The replies a thread draws now: all of them once opened out, the newest few before. */
export const shownReplies = (t: ThreadInfo): ChatMessage[] => (t.expanded ? t.replies : t.replies.slice(-SHOWN_REPLIES))

/** "1 more reply", "5 more replies". */
export const moreReplies = (n: number): string => `${n} more ${n === 1 ? 'reply' : 'replies'}`

/** How many replies are not drawn (counted from the thread's own total, which may be more than the page holds). */
export const hiddenReplies = (t: ThreadInfo): number => (t.expanded ? 0 : Math.max(0, t.total - shownReplies(t).length))

/** A search hit's words cut to one line around where it matches, as runs of text, each marked where it is a word that was searched for. */
export function snippetOf(text: string, words: string, width = 110): { text: string; hit: boolean }[] {
  const flat = text.replace(/\s+/g, ' ').trim()
  const terms = [...new Set(words.toLowerCase().split(/\s+/).filter((w) => w !== ''))].sort((a, b) => b.length - a.length)
  const lower = flat.toLowerCase()
  let first = -1
  for (const t of terms) {
    const at = lower.indexOf(t)
    if (at >= 0 && (first < 0 || at < first)) first = at
  }
  const start = first <= 20 || flat.length <= width ? 0 : first - 20
  const end = Math.min(flat.length, start + width)
  const cut = `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`
  if (terms.length === 0) return [{ text: cut, hit: false }]
  const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const runs: { text: string; hit: boolean }[] = []
  let last = 0
  for (const m of cut.matchAll(new RegExp(escaped.join('|'), 'gi'))) {
    const at = m.index ?? 0
    if (at > last) runs.push({ text: cut.slice(last, at), hit: false })
    runs.push({ text: m[0], hit: true })
    last = at + m[0].length
  }
  if (last < cut.length) runs.push({ text: cut.slice(last), hit: false })
  return runs
}
