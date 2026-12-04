// "Send later": hold a draft's send for a time, on the card. The picker reads the time on the COMPANY's clock (the zone is named under the box), wherever the browser is, as the booking form does. Nothing is sent when the time is
// set: the inbox plans the send now with every check a send has and says in its own words why it cannot (a subject missing, a reply that arrived since the thread was read), and stores the time; the inbox's alarm makes the
// send itself at the time, through the same path as Send, and judges every refusal THEN. A send held at its time comes back as the card's own note (`draft.refusal`, which the card already shows), and a notification.
//
// A scheduled card shows its time, who scheduled it (Claude, when it did so on the owner's word), and offers Change and Cancel. Editing the draft ends the schedule (the inbox does it, and says so on the card).
import { useState } from 'react'
import type { InboxDraft } from '@space/workspace'
import type { DraftView } from '../conversation'
import { Glyph } from './icons'
import { parseLocal, toLocal, whenWords } from './invite'
import { Say, useAction } from './settings-parts'
import { postView } from './views'

/** How far ahead the box starts, and its step: an hour from now, on a quarter of the hour. */
const START_AFTER_MS = 60 * 60_000
const QUARTER_MS = 15 * 60_000

/** The box's starting time: an hour ahead, rounded up to the quarter hour, as the value a `datetime-local` box holds. */
export const startingWhen = (now: number, zone: string): string => toLocal(Math.ceil((now + START_AFTER_MS) / QUARTER_MS) * QUARTER_MS, zone)

/** What the card says of a schedule: when, and whose it is. */
export const scheduledWords = (scheduled: NonNullable<DraftView['scheduled']>, zone: string): string =>
  `Scheduled to send ${whenWords(scheduled.at, zone)}${scheduled.by === 'claude' ? ', set by Claude on your word' : ''}. It is checked again then, and not sent if anything has changed.`

export function ScheduledNote({ draft, zone, busy, onChange, onChanged }: { draft: DraftView; zone: string; busy: boolean; onChange(): void; onChanged(): void }) {
  const action = useAction()
  const scheduled = draft.scheduled
  if (scheduled === undefined) return null
  const cancel = async () => {
    await action.run(() => postView<InboxDraft>('draft-unschedule', { draftId: draft.id }), 'Cancelled.')
    // Cancelled or refused (it was spent a moment ago), the card is read again.
    onChanged()
  }
  return (
    <div className="send-later-note" data-testid="draft-scheduled">
      <p className="cnotice ok" role="status" data-tone="ok">
        <Glyph name="mail" size={13} />
        <span data-testid="draft-scheduled-words">{scheduledWords(scheduled, zone)}</span>
      </p>
      <div className="stuck-bar">
        <button type="button" className="btn" disabled={busy || action.busy} onClick={onChange} data-testid="schedule-change">
          Change time
        </button>
        <button type="button" className="btn" disabled={busy || action.busy} onClick={() => void cancel()} data-testid="schedule-cancel">
          Cancel send
        </button>
      </div>
      {action.say && <Say say={action.say} />}
    </div>
  )
}

export function SendLaterForm({ draft, zone, now = Date.now(), onClose, onChanged }: { draft: DraftView; zone: string; now?: number; onClose(): void; onChanged(): void }) {
  const [when, setWhen] = useState(() => (draft.scheduled !== undefined ? toLocal(draft.scheduled.at, zone) : startingWhen(now, zone)))
  const action = useAction()
  const at = parseLocal(when, zone)
  const set = async () => {
    // Enter in the box submits the form whether or not the button is on: a time that has passed is never asked.
    if (action.busy || at === null || at <= now) return
    const ok = await action.run(() => postView<InboxDraft>('draft-schedule', { draftId: draft.id, rev: draft.rev, through: draft.through, at }), 'Scheduled.')
    // Scheduled or refused (the draft moved on, a reply arrived), the card is read again: it shows the time, or the draft as it now is.
    onChanged()
    if (ok) onClose()
  }
  return (
    <form
      className="schedule send-later"
      data-testid="send-later-form"
      aria-label="Send later"
      onSubmit={(e) => {
        e.preventDefault()
        void set()
      }}
    >
      <label className="field">
        <span className="sub">Send on</span>
        <input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} data-testid="send-later-when" />
        <span className="sub">On {zone.replace('_', ' ')} time, the company's clock.</span>
      </label>
      <p className="sub">The space sends it itself at that time, as it stands now. If a new message has arrived by then, or anything about the draft has changed, it is not sent: it stays here, with the reason, and you are told.</p>
      {at !== null && at <= now && (
        <p className="sub" role="alert" data-testid="send-later-past">
          That time has passed.
        </p>
      )}
      <div className="schedule-bar">
        <button type="submit" className="btn primary" disabled={action.busy || at === null || at <= now} data-testid="send-later-set">
          {action.busy ? 'Scheduling' : 'Schedule it'}
        </button>
        <button type="button" className="btn" onClick={onClose} disabled={action.busy} data-testid="send-later-close">
          Close
        </button>
      </div>
      {action.say && <Say say={action.say} />}
    </form>
  )
}
