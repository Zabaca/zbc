/**
 * Scheduled sends: the part that is made when a time comes (the part that stores a schedule is the store's, `scheduleSend`, src/store/mail.ts; what a schedule row is, src/store/schedule.ts).
 *
 * Gmail's API has no scheduled send, so the space does it: the Durable Object's alarm runs `runDue`, which makes, for each schedule whose time has come, THE SEND ITSELF through the very path a press of Send (or Claude's
 * `send`) takes, `Mailroom.sendDraft`, with the fields the schedule was made with (the revision, `through`, the owner's instruction when Claude scheduled it, the picture's fingerprint) and the actor that scheduled it.
 * This file decides nothing about whether a message may go. Every refusal the send path has applies, and is judged at THIS moment on what is true now: a message arrived on the conversation after what was read or after
 * the instruction, the draft or its recipients changed after the instruction, Claude's switch is off, the account is not connected, a Telegram chat is one to a channel. Any refusal means the draft is NOT sent: it stays a
 * draft with no schedule, carries the reason on its card, the audit has it, and the owner's devices are told.
 *
 * ONE ATTEMPT. The schedule is spent before the send is made (`takeScheduledSend`), by the first reader, so a send is never made twice from a schedule and a schedule cancelled a moment ago is obeyed. A send that
 * comes back refused leaves the draft a draft (the held note); one that comes back claimed (a Telegram or texts send the bridge now owes, or a send whose outcome Gmail never reported) is the draft's own state to
 * show, and is not held. A time the object was not running for is made at the next alarm, unless it is more than `SCHEDULE_LATE_MS` late: then it is held, not sent.
 */

import type { MailStore } from './store/mail'
import {
  heldNote,
  missedNote,
  SCHEDULE_LATE_MS,
  type ScheduledBy,
  type ScheduledSend,
  SEND_WATCH_FOR_MS,
  timeWords,
} from './store/schedule'
import type { Result } from './store/store'
import type { MessageRow, SendRequest } from './types'

/** What a notification of a held send says, and for whom: it is told to the devices of the person who scheduled the send (the owner, for Claude's), the way a new message is. */
export interface HeldSend {
  draftId: string
  /** The person the draft is to, as the card names them. */
  name: string
  /** The key the space opens that person's conversation by (src/notify/rule.ts `messagePayload`). */
  person: string
  conversationId: string | null
  /** The mailbox the draft goes from, for the devices that may see it (`canSee`); null for the owner's alone. */
  mailboxId: string | null
  /** The person whose devices are told: the one who scheduled it (a send Claude scheduled is the owner's). */
  forActor: string
  /** The sentence that says why, as the card shows it. */
  note: string
  at: string
  /**
   * `held`: nothing was sent, and the draft is a draft with the reason on it. `unknown`: the send was made and its outcome was not reported (Gmail never said whether it went out), so the draft shows as a send to check and
   * the person is asked to look: nobody is watching a send made at a time.
   */
  outcome: 'held' | 'unknown'
}

export interface ScheduledSendsPorts {
  store: MailStore
  /** The send path: `Mailroom.sendDraft`. */
  send(id: string, input: SendRequest, actor: string): Promise<Result<MessageRow>>
  /** Tell the person a send was held. A failure is logged and never changes what was held. */
  notify(held: HeldSend): Promise<void>
  now(): Date
  /** The company's time zone, for the time a note names. */
  zone: string
}

export class ScheduledSends {
  constructor(private readonly ports: ScheduledSendsPorts) {}

  /**
   * Make every send whose time has come, then look at the ones made earlier and owed to a bridge (`checkWatches`). Never throws: the alarm that runs it has other work, and a failure here is a held send or a log line, never a failed alarm. One at a time, earliest first: a send goes through the
   * Mailroom's own turn-taking, so none overlaps another.
   */
  async runDue(): Promise<void> {
    let due: ReturnType<MailStore['dueScheduledSends']>
    try {
      due = this.ports.store.dueScheduledSends()
    } catch (error) {
      console.error('scheduled sends: could not read the schedules', error)
      return
    }
    for (const { id, schedule } of due) {
      try {
        await this.makeOne(id, schedule)
      } catch (error) {
        console.error('scheduled sends: one send failed', error)
      }
    }
    // Then the sends made earlier and owed to a bridge, which it may have sent back since.
    await this.checkWatches()
  }

  /**
   * Look at the scheduled sends that were made and are owed to a bridge (Telegram's, the texts'): the claim succeeded, but the bridge may refuse it afterwards or never take it, and either puts the draft back with the reason
   * on its card. Nobody is watching a send made at a time, so the person who scheduled it is told, as for a held send. Run by the alarm and after each outcome a bridge reports. Never throws.
   */
  async checkWatches(): Promise<void> {
    const store = this.ports.store
    let watches: ReturnType<MailStore['sendWatches']>
    try {
      watches = store.sendWatches()
    } catch (error) {
      console.error('scheduled sends: could not read the sends being watched', error)
      return
    }
    for (const { id, watch } of watches) {
      try {
        const draft = store.messageById(id)
        const waited = this.ports.now().getTime() - Date.parse(watch.since)
        const who = { actor: watch.actor, by: watch.by }
        if (!draft || (draft.status !== 'draft' && draft.status !== 'sending')) {
          // Gone, or filed as sent: the bridge took it.
          store.dropSendWatch(id)
        } else if (draft.status === 'draft') {
          // Sent back: the card already says why (the bridge's refusal, or that it was never offered); the person is told the same.
          store.dropSendWatch(id)
          await this.tell(
            id,
            who,
            heldNote(watch.at, this.ports.zone, draft.refusal ?? 'The bridge did not send it.'),
            'held',
          )
        } else if (draft.sendingOnTelegram !== true && draft.sendingOnPhone !== true) {
          // It can no longer land and nothing said whether it did: the owner settles it, and is asked to look.
          store.dropSendWatch(id)
          await this.tell(
            id,
            who,
            `The send scheduled for ${timeWords(watch.at, this.ports.zone)} may or may not have gone out. The bridge did not say, so it was not sent again: check the chat.`,
            'unknown',
          )
        } else if (waited > SEND_WATCH_FOR_MS) store.dropSendWatch(id)
      } catch (error) {
        console.error('scheduled sends: one watched send failed', error)
      }
    }
  }

  private async makeOne(id: string, schedule: ScheduledSend): Promise<void> {
    const store = this.ports.store
    const draft = store.messageById(id)
    // The draft is gone or is no longer one (sent another way, marked sent, deleted): there is nothing left to hold or to say.
    if (draft?.direction !== 'out' || draft.status !== 'draft') {
      store.dropScheduledSend(id)
      return
    }
    if (this.ports.now().getTime() - Date.parse(schedule.at) > SCHEDULE_LATE_MS) {
      await this.hold(id, schedule, missedNote(schedule.at, this.ports.zone))
      return
    }
    if (!store.takeScheduledSend(id, schedule.at)) return
    const input: SendRequest = {
      rev: schedule.rev,
      through: schedule.through,
      ...(schedule.instruction !== null && { instruction: schedule.instruction }),
      ...(schedule.picture !== null && { picture: schedule.picture }),
    }
    let sent: Result<MessageRow>
    try {
      sent = await this.ports.send(id, input, schedule.actor)
    } catch (error) {
      console.error('scheduled sends: the send threw', error)
      // What the draft is now says whether anything went out: one still a draft was not sent; a claimed one is the draft's own state (the card shows it), and the person is asked to look.
      if (store.messageById(id)?.status === 'draft') {
        await this.hold(id, schedule, 'The space could not make the send (an error on its side). Nothing was sent.')
      } else await this.askToCheck(id, schedule, 'The space could not finish the send (an error on its side).')
      return
    }
    if (sent.ok) {
      // Claimed and owed to a bridge (Telegram, texts): ok only means it was handed on, and the bridge may still refuse it, so it is watched.
      if (store.messageById(id)?.status === 'sending') store.watchSend(id, schedule)
      return
    }
    const after = store.messageById(id)?.status
    if (after === 'draft') await this.hold(id, schedule, sent.error)
    // Not a draft any more and refused 409: somebody else's claim got there first (the owner pressed Send now in the same moment), and their send is theirs to see. Stay quiet.
    else if (sent.status !== 409) await this.askToCheck(id, schedule, sent.error)
  }

  private async hold(id: string, schedule: ScheduledSend, reason: string): Promise<void> {
    const note = reason.startsWith('Held:') ? reason : heldNote(schedule.at, this.ports.zone, reason)
    this.ports.store.holdScheduledSend(id, schedule, note)
    await this.tell(id, schedule, note, 'held')
  }

  /** A send made at its time whose outcome nobody reported: the draft's own state says so on its card, and the person is told, because nobody is watching a send made at a time. */
  private async askToCheck(id: string, schedule: ScheduledSend, reason: string): Promise<void> {
    await this.tell(
      id,
      schedule,
      `The send scheduled for ${timeWords(schedule.at, this.ports.zone)} may or may not have gone out. ${reason}`,
      'unknown',
    )
  }

  private async tell(
    id: string,
    schedule: { actor: string; by: ScheduledBy },
    note: string,
    outcome: HeldSend['outcome'],
  ): Promise<void> {
    const store = this.ports.store
    const notice = store.heldNotice(id)
    if (notice === null) return
    try {
      await this.ports.notify({
        draftId: id,
        ...notice,
        // A send Claude scheduled is the owner's to be told of.
        forActor: schedule.by === 'claude' ? store.owner.email : schedule.actor,
        note,
        at: this.ports.now().toISOString(),
        outcome,
      })
    } catch (error) {
      console.error('scheduled sends: could not tell anyone about a scheduled send', error)
    }
  }
}
