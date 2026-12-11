// Which calls into the inbox's store change what its screens show, for the live object to be told (the space's ADR 0019).
//
// After a change has been STORED the store tells the company's live object that mail moved (packages/workspace/src/live.ts), and the open pages read the mail screens again. The message names no conversation: a
// person's conversation is joined across their addresses, which the store's calls do not all carry, so the page reads the open conversation again (a message that names none re-reads it).
//
// The Durable Object's `call` runs only the names on the lists in app.ts, so the lists here are the same names split in two: the calls that CHANGE something a screen draws, and the rest. A call that only
// reads, and the few that write what no live screen follows (a device, a sending switch, the spam check's switch, a compose key's bookkeeping), are in `UNFOLLOWED`. test/live.test.ts holds the two lists to every
// name `call` accepts, so a method added later is put in one on purpose, and a write that is forgotten shows up as a test failure, not as a page that never updates.
//
// Kept apart from durable.ts, which touches the Workers runtime, so `bun test` loads it.

import type { Install } from '@space/workspace'

/** The calls after which mail (a conversation, a message, a draft, a contact, a mailbox, a queue count) is different. */
export const CHANGING_CALLS = [
  // the store: contacts, drafts and the outbox
  'renameContact',
  'assignClient',
  'mergeContacts',
  'splitIdentity',
  'updateDraft',
  'deleteDraft',
  'markSent',
  'unmarkSent',
  'importOutbox',
  // a draft's send held for a time, or taken off one (the card shows the time)
  'scheduleSend',
  'cancelScheduledSend',
  // the Mailroom: close, reopen and read marks, mailboxes, drafts, sending
  'changeConversation',
  'connectMailbox',
  'createDraft',
  'disconnectMailbox',
  'receivePush',
  'requestSync',
  'resolveSend',
  'runDaily',
  'sendDraft',
  // a picture put on a Telegram draft (the card shows it)
  'putDraftPicture',
  // the JMAP room (mailboxes on the mail server): the server told the inbox of a change, a sync asked for, the daily pass
  'receiveJmapPush',
  'requestJmapSync',
  'runJmapDaily',
  // the Telegram bridge: messages, edits and deletions it pushed, and what it says of itself (Settings' card and the menu's line)
  'pushTelegram',
  'telegramEvents',
  'telegramStatus',
  // a photo or a voice note the bridge brought (a thumbnail or a player appears), and what became of one it could not get (the line under the message), or of a send
  'keepTelegramMedia',
  'telegramOutcomes',
  // a file of a text the bridge brought (a thumbnail or a player appears)
  'keepTextsMedia',
  // the texts bridge: texts, edits, deletions and read marks it pushed, what it says of itself (Settings' card and the menu's line), what became of a chat brought back, and a chat left out or brought back
  'pushTexts',
  'textsEvents',
  'textsStatus',
  'textsOutcomes',
  'leaveOutTextChat',
  'bringBackTextChat',
  // Cloudflare's mail and its delivery reports (a bounce)
  'fileArrival',
  'keepDeliveryEvents',
  // the assistant: Bulk and back, and a draft written in the draft chat
  'setSpam',
  'chat',
  // a restore (armed here; it takes effect at the object's next start, where the object tells again)
  'confirmRestore',
  // the space's part: a send, a draft made from a new email, a draft thrown away, a contact's profile, an undone merge
  'createComposeDraft',
  'finishCompose',
  'discardComposed',
  'saveContactProfile',
  'undoMerge',
  // the company's leads: a lead moved, made by hand, or sent by the company's site (the board, the person's card and the menu's count)
  'moveLead',
  'makeLead',
  'receiveLead',
] as const

/** Every other name `call` accepts: reads, and writes that no live screen follows. */
export const UNFOLLOWED_CALLS = [
  // the space's five reads, run whole in the object (src/space-reads.ts); what they ask of the store goes through `call` again and tells if it changed anything
  'readPeople',
  'readNavigation',
  'readMessagesWith',
  'readDrafts',
  'readSearch',
  'listContacts',
  'getContact',
  'suggestionContacts',
  'clientCard',
  'clientUsage',
  'listConversations',
  // what changed since a number (a watcher's read): it settles the summary a call that wrote has already settled, and tells nobody
  'changedSince',
  // what the kept summary is doing, for a person to read on a real store: numbers and names, a read
  'summaryState',
  'listQueueFacts',
  'bulkReport',
  'searchConversations',
  'getConversation',
  'listDrafts',
  'messageById',
  'listAudit',
  'mailboxStatus',
  'mailboxStatuses',
  'cloudflareMailboxes',
  'cloudflareMailboxMarks',
  // the bridge's work request is its heartbeat, asked every few seconds: it writes one stamp a minute, which no live screen follows (the amber line reads the time on its next read)
  'telegramWork',
  'telegramMailboxes',
  // the texts bridge's work request is its heartbeat as Telegram's is; the mailbox's status and the left-out list are reads
  'textsWork',
  'textsMailboxes',
  'textsLeftOutList',
  // the picture of a send the bridge is being offered: a read, nothing a screen follows
  'readTelegramPicture',
  'readTextsPicture',
  'jmapMailboxes',
  // the calendar's door: who is connected, and a calendar-only access token. Nothing a mail screen draws.
  'calendarAccess',
  'calendarGrants',
  'claudeSending',
  'setClaudeSending',
  'listClaudeSends',
  // Claude's calendar writes (the space's ADR 0023): the audit's record of a request and what came of it, and the read of them. A mail screen draws none of it.
  'beginCalendarWrite',
  'noteCalendarWrite',
  'listCalendarWrites',
  'beginChatSend',
  'noteChatSend',
  'listChatSends',
  'prepareReply',
  'readAttachment',
  'addDevice',
  'notificationSettings',
  'removeDevice',
  'sendTestNotification',
  // a new lead told to the devices: the lead itself is stored (and followed) by `receiveLead`
  'notifyLead',
  // a booking a visitor made on a booking link, told to the owner's devices (the calendar asks it, the space's ADR 0025)
  'notifyBooking',
  'deliverNotifications',
  'setAssistant',
  'assistantUsage',
  'restoreBookmarks',
  'prepareRestore',
  'restartForRestore',
  'claimCompose',
  'noteCompose',
  'releaseCompose',
  'composeOutcome',
  'spaceContact',
  'spaceContactsWith',
  'spaceConversations',
  'spaceSearch',
  'spaceMessages',
  'spaceContacts',
  'spaceContactProfile',
  'spaceRowCounts',
  'spaceLeads',
  'openLeadCount',
  'leadsMailboxId',
  // the sent log, for the space's reads door: a read of the audit, nothing a screen draws
  'sentLog',
  // who may see which mail: what a person is on, and the mailbox of one conversation or message (src/queue.ts `canSee`)
  'mailScope',
  'mailboxPeopleList',
  'automaticBusinessSender',
  'contactIdOfIdentity',
  'mailboxOfConversation',
  'mailboxOfMessage',
] as const

const CHANGING = new Set<string>(CHANGING_CALLS)

/** Whether a call into the store changes what the screens draw. */
export const changesMail = (method: string): boolean => CHANGING.has(method)

/**
 * The people the inbox's mail may be for: everyone of the install, the owner first. Which mail each may see is the inbox's own rule (src/queue.ts `canSee`), applied to every read their page makes in answer; the message
 * names no conversation and nothing of what changed, so telling a person who is on no mailbox only costs their page a read it is refused.
 */
export const inboxPeople = (install: Install): string[] => [
  install.owner().address,
  ...install.people.map((p) => p.address).filter((a) => a !== install.owner().address),
]
