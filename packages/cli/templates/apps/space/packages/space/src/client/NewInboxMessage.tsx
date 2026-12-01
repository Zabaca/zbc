// New message, in the Inbox's detail pane: a person first, then the way to reach them. The Inbox holds email, Telegram and texts, and each reaches a person differently, so the box
// asks who before how and offers only the ways that can carry a message today:
//
//   Email     any address the person has, or one typed: the New email box opens on it.
//   Telegram  a chat the inbox already holds with them that takes a reply: their conversation opens with that chat chosen. The bridge sends only in a chat that exists, so a person
//             with no chat is told to start one in Telegram, not offered a box that cannot send.
//   Text      a text chat the inbox holds: their conversation opens on it. The inbox cannot send a text, so the line says the message goes from the phone.
//
// `ways` is pure and the view draws from literal state, so the tests check both without a browser. `NewInboxMessagePane` reads the people and, for the one picked, their conversation.
import { type MouseEvent, useEffect, useMemo, useState } from 'react'
import type { ConversationAnswer } from '../conversation'
import type { PeopleAnswer, PeopleEntry } from '../people'
import { read } from './api'
import { Glyph } from './icons'
import { NEW_EMAIL } from './NewEmail'
import { addressOf } from './newmailRules'
import { useJson } from './People'
import { INBOX, inboxPath } from './route'

/** The key the detail pane is on for a new message: not a person's address, so it can never be a conversation's. */
export const NEW_MESSAGE = 'new-message'

/** The query a conversation opened from here carries: the thread its reply box starts on. */
export const START_THREAD = 'thread'

export type Way =
  | { kind: 'email'; address: string }
  | { kind: 'telegram'; thread: string; label: string }
  | { kind: 'text'; thread: string; label: string }

/** A way the person cannot be reached by from here, and why, so the box says so rather than leaving it out without a word. */
export interface NoWay {
  kind: 'telegram'
  why: string
}

/** Where a way goes: the New email box on the address, or the person's conversation on the chosen thread. */
export function pathOf(way: Way, conversationKey: string | null): string {
  if (way.kind === 'email' || conversationKey === null) return `${inboxPath(NEW_EMAIL)}?to=${encodeURIComponent(way.kind === 'email' ? way.address : '')}`
  return `${inboxPath(conversationKey)}?${START_THREAD}=${encodeURIComponent(way.thread)}`
}

/**
 * The ways a message can reach this person from the Inbox, email first, then Telegram, then texts. `answer` is their conversation, null when nothing has been said with them by
 * email (there are then no chats to offer).
 */
export function ways(entry: PeopleEntry, answer: ConversationAnswer | null): { ways: Way[]; none: NoWay[] } {
  const out: Way[] = entry.addresses.map((address) => ({ kind: 'email', address }))
  const none: NoWay[] = []
  const threads = answer?.threads ?? []
  const telegram = threads.filter((t) => t.kind === 'telegram' && t.canReply && t.telegramChat !== 'channel' && !t.bulk)
  for (const t of telegram) out.push({ kind: 'telegram', thread: t.conversationId, label: t.telegramChat === 'group' ? `Telegram group${t.subject ? `: ${t.subject}` : ''}` : 'Telegram' })
  if (telegram.length === 0)
    none.push({ kind: 'telegram', why: `No Telegram chat with ${entry.name} yet. Start one in Telegram: it appears here once it does, and you can write in it from the space.` })
  // A chat in the texts mailbox, or a text filed by hand: both are the person's number, and both are sent from the phone.
  for (const t of threads) if ((t.textChat === true || t.kind === 'sms') && !t.bulk) out.push({ kind: 'text', thread: t.conversationId, label: 'Text' })
  return { ways: out, none }
}

/** The people a message can go to, the ones whose names or addresses hold what was typed. Automated senders are left out: nobody writes to a newsletter. */
export function matching(people: PeopleAnswer | null, q: string): PeopleEntry[] {
  const wanted = q.trim().toLowerCase()
  const all = (people?.entries ?? []).filter((e) => !e.automated && (e.addresses.length > 0 || e.said.mail))
  const found = wanted === '' ? all : all.filter((e) => e.name.toLowerCase().includes(wanted) || e.addresses.some((a) => a.includes(wanted)))
  return found.sort((a, b) => a.name.localeCompare(b.name))
}

const WAY_GLYPH = { email: 'mail', telegram: 'chat', text: 'phone' } as const

export interface ViewProps {
  q: string
  onQ(q: string): void
  people: readonly PeopleEntry[]
  /** The people list could not be read: said, and an email to a typed address is still offered. */
  peopleProblem: string | null
  /** Who was picked, once one is. */
  picked: PeopleEntry | null
  onPick(entry: PeopleEntry | null): void
  /** The picked person's ways, or null while their conversation is being read. */
  reach: { ways: Way[]; none: NoWay[] } | null
  /** Their conversation could not be read: only email is offered, and this says why. */
  reachProblem: string | null
  onWay(way: Way): void
  /** An email to the address typed, when it is one no person in the list has. */
  onTyped(address: string): void
  onBack(e: MouseEvent<HTMLAnchorElement>): void
}

export function NewInboxMessageView(p: ViewProps) {
  const typed = addressOf(p.q)
  const typedIsNew = typed !== null && !p.people.some((e) => e.addresses.includes(typed))
  return (
    <div className="newmail" data-testid="new-message">
      <a className="back" href={INBOX} onClick={p.onBack} data-testid="back">
        <Glyph name="back" size={14} />
        Inbox
      </a>
      <div className="d-head e-head">
        <div className="grow">
          <h2 data-testid="new-message-title">New message</h2>
          <div className="sub">Choose who it is to, then how: email, Telegram or a text.</div>
        </div>
      </div>
      <div className="newmail-body">
        {p.picked === null ? (
          <>
            <label className="nm-field">
              <span className="nm-label">To</span>
              <input type="text" autoComplete="off" autoFocus value={p.q} placeholder="A name or an email address" onChange={(e) => p.onQ(e.target.value)} aria-label="To" data-testid="nm-search" />
            </label>
            {p.peopleProblem !== null && (
              <p className="sub nm-known" data-testid="nm-people-problem">
                {p.peopleProblem}
              </p>
            )}
            {typedIsNew && (
              <button type="button" className="nm-way" onClick={() => p.onTyped(typed)} data-testid="nm-typed">
                <Glyph name="mail" size={13} />
                <span>Email {typed}</span>
              </button>
            )}
            {p.people.length === 0 ? (
              !typedIsNew && (
                <p className="sub nm-known" data-testid="nm-none">
                  {p.q.trim() === '' ? 'No one yet. Type an email address to write to someone new.' : 'No one by that name. Type their email address to write to them.'}
                </p>
              )
            ) : (
              <ul className="nm-people" data-testid="nm-people">
                {p.people.map((e) => (
                  <li key={e.key}>
                    <button type="button" className="nm-person" onClick={() => p.onPick(e)} data-testid="nm-person" data-key={e.key}>
                      <span className="nm-person-name">{e.name}</span>
                      {e.addresses[0] !== undefined && e.addresses[0] !== e.name && <span className="sub">{e.addresses[0]}</span>}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : (
          <>
            <div className="nm-field">
              <span className="nm-label">To</span>
              <span className="nm-picked" data-testid="nm-picked">
                {p.picked.name}
                <button type="button" className="linkish" onClick={() => p.onPick(null)} data-testid="nm-change">
                  Change
                </button>
              </span>
            </div>
            {p.reach === null ? (
              <p className="sub nm-known" data-testid="nm-reading">
                Reading how you can reach {p.picked.name}
              </p>
            ) : (
              <>
                {p.reach.ways.length === 0 ? (
                  <p className="sub nm-known" data-testid="nm-no-way">
                    There is no way to write to {p.picked.name} from here yet: the space has no email address and no chat for them.
                  </p>
                ) : (
                  <ul className="nm-ways" data-testid="nm-ways">
                    {p.reach.ways.map((w) => (
                      <li key={w.kind === 'email' ? `email:${w.address}` : `${w.kind}:${w.thread}`}>
                        <button type="button" className="nm-way" onClick={() => p.onWay(w)} data-testid="nm-way" data-way={w.kind}>
                          <Glyph name={WAY_GLYPH[w.kind]} size={13} />
                          <span>{w.kind === 'email' ? `Email ${w.address}` : w.label}</span>
                          {w.kind === 'text' && <span className="sub">The space shows the chat. You send the text from your phone.</span>}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {p.reachProblem === null && p.reach.none.map((n) => (
                  <p key={n.kind} className="sub nm-known" data-testid="nm-not" data-way={n.kind}>
                    {n.why}
                  </p>
                ))}
              </>
            )}
            {p.reachProblem !== null && (
              <p className="sub nm-known" data-testid="nm-reach-problem">
                {p.reachProblem}
              </p>
            )}
          </>
        )}
      </div>
    </div>
  )
}

export interface PaneProps {
  go(path: string): void
}

export function NewInboxMessagePane({ go }: PaneProps) {
  const people = useJson<PeopleAnswer>('/api/people')
  const [q, setQ] = useState('')
  const [picked, setPicked] = useState<PeopleEntry | null>(null)
  const [answer, setAnswer] = useState<{ key: string; answer: ConversationAnswer | null; problem: string | null } | null>(null)

  // The picked person's conversation, read once each time one is picked: it says which chats they have. Someone with nothing said by email has none to read.
  useEffect(() => {
    if (picked === null) return setAnswer(null)
    const key = picked.conversationKey
    if (key === null || !picked.said.mail) return setAnswer({ key: picked.key, answer: null, problem: null })
    setAnswer(null)
    const ctl = new AbortController()
    void read<ConversationAnswer>(`/api/conversation?key=${encodeURIComponent(key)}&scope=mail`, ctl.signal).then((r) => {
      if (ctl.signal.aborted) return
      setAnswer(
        r.ok
          ? { key: picked.key, answer: r.value, problem: null }
          : { key: picked.key, answer: null, problem: `Their conversation could not be read just now, so only email is offered.${r.message ? ` ${r.message}` : ''}` },
      )
    })
    return () => ctl.abort()
  }, [picked])

  const shown = useMemo(() => matching(people.value, q), [people.value, q])
  const reach = picked !== null && answer !== null && answer.key === picked.key ? ways(picked, answer.answer) : null
  const problem = people.problem !== null && people.value === null ? 'The people list could not be read just now. You can still type an email address.' : null
  return (
    <NewInboxMessageView
      q={q}
      onQ={setQ}
      people={shown}
      peopleProblem={problem}
      picked={picked}
      onPick={setPicked}
      reach={reach}
      reachProblem={answer?.problem ?? null}
      onWay={(w) => picked !== null && go(pathOf(w, picked.conversationKey))}
      onTyped={(address) => go(pathOf({ kind: 'email', address }, null))}
      onBack={(e) => {
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
        e.preventDefault()
        go(INBOX)
      }}
    />
  )
}
