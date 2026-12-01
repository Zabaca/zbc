/**
 * The kinds of mailbox the store holds, and the few QUESTIONS the code asks of a kind, each named once. A fourth kind (JMAP, on the install's own mail server) joined Gmail, Cloudflare and Telegram, and the
 * rule for adding one is: decide per question, never add the kind to every condition that mentions another.
 *
 * - **The server's labels are the truth** (Gmail and JMAP): a conversation is read and open by the labels its messages carry, which the server gives and the inbox only mirrors; a change a person makes is made on
 *   the server first. Cloudflare's and Telegram's conversations have no server behind them, and the inbox's own stamps are the whole state.
 * - **Our own addresses are the mailbox's and its domain** (Cloudflare and JMAP): the mailbox's address and every address on its domain are ours (never a recipient, never copied, never an outside participant); Gmail's own
 *   addresses are the owner's and every mailbox's. `belongsToMailbox` and `isOurs` below are the one place that says it: a reply's plan, a draft's Cc and a send's recipients all ask them.
 * - **Email at all** (Gmail, Cloudflare, JMAP): the kinds a draft can be written for, a spam call made on and an address sent from; Telegram's chats and texts are none of these.
 * - **The inbox's own stamps are the whole state** (Cloudflare, Telegram, texts): `ownsItsStamps`.
 * - **Where the server's ids are kept**: Gmail's in `gmail_id` and `gmail_thread_id`, JMAP's in `jmap_id` and `jmap_thread_id` (migration 18). Gmail's columns keep meaning Gmail.
 */

import { GMAIL_ACTOR, JMAP_ACTOR } from '../types'

export type MailboxKind = 'gmail' | 'cloudflare' | 'telegram' | 'jmap' | 'texts'

export const isMailboxKind = (v: unknown): v is MailboxKind =>
  v === 'gmail' || v === 'cloudflare' || v === 'telegram' || v === 'jmap' || v === 'texts'

/**
 * No server's labels behind the conversation, and nothing of the owner's is written back to where it came from (Cloudflare, Telegram and texts): the inbox's own read and closed stamps are the whole state, a message
 * that came in counts without a server id, and the phone's or the chat app's own folders are never touched. (Texts' read marks to the phone go through their own owed work, the owner's opening alone, never a label: decision 40.)
 */
export const ownsItsStamps = (kind: MailboxKind | null): boolean =>
  kind === 'cloudflare' || kind === 'telegram' || kind === 'texts'

/** Read and open come from the labels a server gives (Gmail, JMAP), not from the inbox's own stamps. */
export const labelsAreTruth = (kind: MailboxKind | null): boolean => kind === 'gmail' || kind === 'jmap'

/** The mailbox's address and its whole domain are ours (Cloudflare, JMAP). */
export const domainIsOurs = (kind: MailboxKind | null): boolean => kind === 'cloudflare' || kind === 'jmap'

/** What the own-address rule needs of a business mailbox (a Cloudflare or JMAP one): its address and the domain whose addresses are all ours. */
export interface MailboxDomain {
  /** Lower case, bare. */
  address: string
  /** Lower case: the part after the @. */
  domain: string
}

/** Whether an address is a business mailbox's own or on its domain: never a recipient of a reply, never copied, never an outside participant, never a sender whose mail notifies. */
export const belongsToMailbox = (mailbox: MailboxDomain, address: string): boolean =>
  address === mailbox.address || address.endsWith(`@${mailbox.domain}`)

/**
 * Whether `address` is ours for a message that goes out (or came in) through `business`, a business mailbox, or through Gmail when `business` is null: a business mailbox's address and its whole domain,
 * else every address of the owner's (`own`, lower case: the owner's and each mailbox's).
 */
export const isOurs = (business: MailboxDomain | null, own: ReadonlySet<string>, address: string): boolean =>
  business ? belongsToMailbox(business, address) : own.has(address)

/** The columns a mailbox's server ids are kept in. A closed table, so a name here is safe to put in SQL. */
export interface IdColumns {
  message: 'gmail_id' | 'jmap_id'
  thread: 'gmail_thread_id' | 'jmap_thread_id'
}
export const idColumns = (kind: MailboxKind | null): IdColumns =>
  kind === 'jmap'
    ? { message: 'jmap_id', thread: 'jmap_thread_id' }
    : { message: 'gmail_id', thread: 'gmail_thread_id' }

/** A message the server holds (it has a server id of either kind): the SQL for a query over `message` aliased as `alias`. */
export const heldOnServer = (alias = ''): string => {
  const p = alias === '' ? '' : `${alias}.`
  return `(${p}gmail_id IS NOT NULL OR ${p}jmap_id IS NOT NULL)`
}

/** The mailboxes mail is written from and judged in: everything but Telegram and texts. */
export const EMAIL_KINDS = ['gmail', 'cloudflare', 'jmap'] as const
export const isEmailKind = (kind: string | null): boolean =>
  kind !== null && (EMAIL_KINDS as readonly string[]).includes(kind)

/** Who a change the server told the inbox of is stamped as: the JMAP mailbox's, or Gmail's. */
export const serverActorOf = (kind: MailboxKind | null): string => (kind === 'jmap' ? JMAP_ACTOR : GMAIL_ACTOR)

/** Where the words say a mailbox's mail is held ("no thread in Gmail", "no thread on the mail server"). */
export const whereHeldWords = (kind: MailboxKind | null): string =>
  kind === 'jmap' ? 'on the mail server' : 'in Gmail'

/** A message the mailbox sent is filed in a folder of its own on the server (JMAP's Sent), not in a label that Close and Reopen could take off. */
export const sentIsAFolder = (kind: MailboxKind | null): boolean => kind === 'jmap'

/**
 * Which kind of group-or-channel chat a conversation is, as ONE answer for every mailbox that has them: Telegram's own `telegram_kind` (`group` or `channel`), and a texts mailbox's group (`text_kind` = `group`), which is a
 * `group` in every question the code asks of one (its messages are filed under their senders, it is judged by no one who last spoke in it, it is never Needs reply, People leaves its contact out). NULL for a one-to-one chat of
 * either, and for everything else. The SQL for a query over `conversation` aliased as `alias`.
 */
export const chatKindSql = (alias = 'c'): string =>
  `coalesce(${alias}.telegram_kind, CASE WHEN ${alias}.text_kind = 'group' THEN 'group' END)`

/**
 * The chat an identity stands for, as one answer: Telegram's `telegram_person.chat` (`group` or `channel`), and the identity that stands for a texts group (a `manual` identity whose address begins `text-group:`, which is no
 * person's and no business sender's: `src/texts/sender.ts`), which stands for a `group`. NULL for every other identity. The SQL for a query over `identity` aliased as `idAlias` left-joined to `telegram_person` as `tpAlias`.
 */
export const identityChatSql = (idAlias: string, tpAlias: string): string =>
  `coalesce(${tpAlias}.chat, CASE WHEN ${idAlias}.kind = 'manual' AND ${idAlias}.address LIKE 'text-group:%' THEN 'group' END)`
