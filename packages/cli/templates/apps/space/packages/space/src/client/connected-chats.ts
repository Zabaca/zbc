// What the page says of a connected chat: one function, so a card in Settings says one sentence for every state, and a table can check each. The state and the times are meet's; the words, and the time in the person's own zone, are here.
// Pure.
import type { MeetConnectedChat } from '@space/workspace'
import { stamp } from './convo'

/** The sentence for a card's state, and whether it needs a look (amber): a chat gone silent, signed out, or whose service cannot be reached. A chat nobody has spoken for yet is waiting, not wrong. */
export function chatWords(c: Pick<MeetConnectedChat, 'state' | 'since' | 'name'>, now: number, zone?: string): { text: string; amber: boolean } {
  const at = (t: number | null) => (t === null ? '' : ` since ${stamp(now, t, zone)}`)
  switch (c.state) {
    case 'live':
      return { text: 'Live', amber: false }
    case 'catching-up':
      return { text: 'Catching up', amber: false }
    case 'paused':
      return { text: 'Paused', amber: false }
    case 'signed-out':
      return { text: `Signed out. ${c.name} needs its bridge signed in again.`, amber: true }
    case 'service-unreachable':
      return { text: `The service is unreachable${at(c.since)}`, amber: true }
    case 'silent':
      return { text: `Silent${at(c.since)}`, amber: true }
    case 'waiting':
      return { text: 'Waiting for its bridge', amber: false }
  }
}

const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`

/** "12 rooms and 340 messages held." */
export const heldWords = (c: Pick<MeetConnectedChat, 'rooms' | 'messages'>): string => `${plural(c.rooms, 'room', 'rooms')} and ${plural(c.messages, 'message', 'messages')} held.`

/** What the Pause switch says it does. */
export const PAUSE_WORDS = 'Pause: stops everything in and out of this chat until you turn it back on; it then catches up.'
