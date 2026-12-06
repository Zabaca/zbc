/// <reference types="vite/client" />

import { DurableObject } from 'cloudflare:workers'
import { createCredentialVault, liveOf, nudgeLive, sendLive, tellLive } from '@space/workspace'
import {
  ARRIVAL_METHODS,
  type ArrivalMethod,
  ASSISTANT_METHODS,
  type AssistantMethod,
  type Env,
  JMAP_METHODS,
  type JmapMethod,
  LEAD_METHODS,
  type LeadMethod,
  MAIL_METHODS,
  type MailMethod,
  NOTIFY_METHODS,
  type NotifyMethod,
  RESTORE_METHODS,
  type RestoreMethod,
  SPACE_METHODS,
  type SpaceMethod,
  STORE_METHODS,
  type StoreMethod,
  TELEGRAM_MEDIA_METHODS,
  TELEGRAM_METHODS,
  TEXTS_METHODS,
  type TelegramMediaMethod,
  type TelegramMethod,
  type TextsMethod,
} from './app'
import { Assistant } from './assistant/assistant'
import { modelOverFetch } from './assistant/model'
import { Arrivals } from './cloudflare/arrivals'
import { bindingSender } from './cloudflare/send'
import { countInbox } from './counts'
import { DEV_EMAIL, DEV_GOOGLE, DEV_PUSH } from './dev'
import { declaredMailboxes, NO_BUCKET } from './entrances'
import { createGoogle } from './gmail/google'
import { Mailroom } from './gmail/mailroom'
import { pushSettings } from './gmail/push'
import type { DeclaredJmap } from './jmap/declared'
import { JmapRoom } from './jmap/room'
import { changesMail, inboxPeople } from './live'
import { Notifications, pushOverFetch } from './notify/deliver'
import { parseVapidKey } from './notify/webpush'
import { inboxOwnerOf, mailboxPeopleOf } from './owner'
import { Restores } from './restore'
import { logIfHeavy, logStepIfHeavy, logTotalIfHeavy, meteredSql, RowsRead } from './rows-read'
import { ScheduledSends } from './scheduled-sends'
import { createSpaceInbox } from './space'
import { SPACE_READ_METHODS, type SpaceReadMethod, SpaceReads } from './space-reads'
import { LeadStore } from './store/leads'
import { SEND_WATCH_EVERY_MS } from './store/schedule'
import { migrate } from './store/schema'
import { SEARCH_STEP } from './store/search-index'
import { assistantKeyFor, googleCredentialsFor, hostedMailboxesFor, spamCheckAiFor } from './switches'
import { TelegramMediaKeeper } from './telegram/media'
import { bundledContent, bundledInstall } from './workspace'

/** How soon a schedule that is already due, and still here after an alarm ran, is asked for again: a send that cannot be made must not make the alarm spin. */
const SCHEDULE_RETRY_MS = 60_000

/**
 * How many conversations the start of the object makes the summary of (`SummaryKeeper.backfill`), at most, before it serves a request: about a quarter of a second at ten times a real store. The rest is made in the alarm's
 * turns, `SUMMARY_TURN_MS` at a time, with the reads answering from the messages meanwhile, so no start is as long as the store is big (a start past 30 seconds is reset and begins again).
 */
const SUMMARY_START_CONVERSATIONS = 2_000
/** How long one turn of the alarm works at the summary (a build, or the daily check), and how long it waits before the next, so a page and a push are served between the turns. */
const SUMMARY_TURN_MS = 200
const SUMMARY_PAUSE_MS = 100
/** How many messages the start of the object puts in the text index (`SearchIndex.step`), at most, before it serves a request; the rest is indexed in the alarm's turns, `SEARCH_STEP` at a time, with every search the scan meanwhile. */
const SEARCH_START_ROWS = 1_000

/** The install's owner, read once from the declaration this Worker was built with. */
const owner = inboxOwnerOf(bundledInstall)

/** The mailboxes on the mail server this deployment declares, none unless the install's `hostedMailboxes` switch is on. A declaration that is not valid declares none, and says why (once, when the object starts): nothing is synced or sent for a mailbox whose declaration cannot be trusted. */
function declaredJmap(env: Env): DeclaredJmap[] {
  const declared = hostedMailboxesFor(bundledInstall, env.INBOX_JMAP_MAILBOXES, owner.email)
  if (declared.ok) return declared.mailboxes
  console.error(`the declared mail server mailboxes are not valid, so none is served: ${declared.error}`)
  return []
}

/**
 * Mail moved: tell the live object, for the owner's open pages. Returns at once and cannot throw into the change (packages/workspace/src/live.ts). Not a method of the class: the runtime exposes every method over RPC.
 * Called only after something was stored (a call or an alarm that wrote a row, `RowsRead.writtenSince`) or a restore took effect (`Restores.announce`): a page told for nothing reads the menu, the list and the open conversation again.
 */
function mailMoved(env: Env): void {
  tellLive(liveOf(env), mailMessage())
}

/** What the live object is told when mail moved: the part and the people, never what changed. */
const mailMessage = (): { part: 'mail'; people: string[] } => ({ part: 'mail', people: inboxPeople(bundledInstall) })

/**
 * The calls after which an object in the bucket may be left to delete: events that deleted a message for everyone, a file kept for a message deleted meanwhile, and every way a draft that carried a picture goes away or
 * loses it (a draft discarded or deleted, a composer's draft whose send was refused, a stuck send the owner says went out, a send settled by its outcome, a picture taken out or replaced). A push is not here, on purpose:
 * it is the busiest call there is, and the one drop row it can leave (a send settled by its copy in the stream, when the copy had kept an object of its own) is swept by the next call in this list.
 */
const SWEEPS_FILES_AFTER: ReadonlySet<string> = new Set([
  'telegramEvents',
  'keepTelegramMedia',
  'telegramOutcomes',
  // the texts bridge's files and pictures are the same objects: a file kept for a message gone meanwhile, a send settled, a chat left out (its messages' files are dropped with it)
  'keepTextsMedia',
  'textsOutcomes',
  'leaveOutTextChat',
  'sendDraft',
  'resolveSend',
  'discardComposed',
  'deleteDraft',
  'putDraftPicture',
  'updateDraft',
])

/** What `InboxDO.call` is asked for by name: every surface the Worker reaches (src/app.ts), and the space's five whole reads. */
type CallName =
  | StoreMethod
  | SpaceMethod
  | LeadMethod
  | TelegramMethod
  | TextsMethod
  | TelegramMediaMethod
  | MailMethod
  | JmapMethod
  | NotifyMethod
  | ArrivalMethod
  | AssistantMethod
  | RestoreMethod
  | SpaceReadMethod

/** How a space read that runs in the object makes one of its steps: a call of the object's own, counted under the read. */
type StepCall = (method: string, args: unknown[]) => Promise<unknown>

/** A space read's account of its steps: its name, and the rows of the steps that returned at once, which it adds to what it read itself. */
interface StepFrame {
  read: string
  claimed: number
}

/**
 * The inbox's Durable Object and the typed face of its `call`: the one file of this package that touches the Workers runtime. The space's Worker defines the class from it (src: packages/space/src/inbox-do.ts
 * subclasses it for one method) and OWNS the store, and serves the machine entrances (Gmail's push,
 * Cloudflare's mail, the delivery reports, the daily pass) through the functions of src/entrances.ts and src/push-door.ts. The inbox has no Worker of its own. Every rule is in app.ts,
 * gmail/ and store/, which run under plain `bun`; this is the shell that supplies the real Durable Object, alarm and network.
 *
 * A MOVED OBJECT RUNS WITH THE ENV OF THE WORKER THAT OWNS THE CLASS: its bucket, its sender, its Workers AI, its secrets and its vars are that Worker's bindings. The space's
 * the Worker's settings (kit/worker-settings.ts) therefore carries every binding below (`RAW`, `EMAIL`, `AI`, the Google, VAPID and Anthropic secrets, `INBOX_MAILBOXES`), and an object that was awake through the
 * hand-over kept the giving Worker's env and code until it restarted (the operator's restart, below).
 *
 * ── ONE OBJECT, NAMED BY A CONSTANT ──────────────────────────────────────
 * Every request goes to the same Durable Object, and that is the design rather
 * than a simplification waiting to be undone. With one mailbox, ordering matters
 * more than sharding: a conditional write and the read it depends on cannot
 * interleave, which the claim and the double press of Send both rely on. The
 * cost is that everything serialises through one object; for one inbox that is
 * not close to a problem. Renaming the constant is a new, empty inbox.
 *
 * ── THE ALARM AND THE CRON ───────────────────────────────────────────────
 * Nothing polls Gmail. A push sets the Durable Object's alarm to now, and the
 * alarm (`alarm()` below) does the work, so a push is answered before any of it
 * starts. Mail Cloudflare delivers is filed in the request, and so is its spam check (a call to the spam classifier that is cut off after a few
 * seconds and cannot fail the filing); only a filing that failed is owed work, which the same alarm retries. The cron trigger in
 * the Worker's settings (kit/worker-settings.ts) runs once a day (src/entrances.ts `runDaily`) and
 * is only the safety net: it renews Gmail's watch and runs one sync from the
 * cursor. Neither is how mail normally arrives.
 */
export class InboxDO extends DurableObject<Env> {
  private readonly inbox: LeadStore
  private readonly mailroom: Mailroom
  private readonly scheduled: ScheduledSends
  private readonly jmapRoom: JmapRoom
  private readonly notifications: Notifications
  private readonly arrivals: Arrivals
  private readonly telegramMedia: TelegramMediaKeeper
  private readonly assistant: Assistant
  private readonly restores: Restores
  /** The space's five reads over a part whose steps are this object's own calls, made under the read that asked for them (`run`), so what the steps read is named for it. */
  private readonly spaceReadsOver: (step: StepCall) => SpaceReads
  /** The rows this object's statements have read, call by call (src/rows-read.ts): a call or an alarm that reads a lot is named in the logs. */
  private readonly rowsRead = new RowsRead()

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    const sql = meteredSql(ctx.storage.sql, this.rowsRead)
    // Before a single request is served, and on every wake from hibernation. THE CALLBACK RUNS AFTER THE CONSTRUCTOR RETURNS (workerd runs it once the constructor is done, which is why `this.inbox` below exists when it does),
    // so everything that needs the schema is IN it, in order: the migrations first, then the people of every mailbox. Anything that read the store in the constructor body would run before the migration and find no table.
    ctx.blockConcurrencyWhile(async () => {
      migrate(sql)
      // Every mailbox's people agree with the declaration this Worker was built with (and none is left with nobody on it), before a single request is served (the inbox's ADR 0004;
      // src/store/people.ts). Writes nothing once settled. A failure is logged and does not stop the start: the lists the migration filled stand.
      try {
        const settled = this.inbox.settleMailboxPeople()
        if (settled > 0) console.log(`inbox: ${settled} mailbox people set to the declaration`)
      } catch (error) {
        console.error('inbox: the mailbox people could not be settled', error)
      }
      // The conversations a write marked and no read has settled since (a call cut off before its own settle) are brought up to date before a request is served, so no page's read pays for them. A failure is logged and does not
      // stop the start: every read settles first.
      this.settleSummary()
      // The first start after migration 24 (and the first after a rule changed) makes the summaries in steps: a bounded number here, the rest in the alarm's turns (`stepSummary`), the reads answering from the messages
      // until it is done. The migration itself made nothing, so a start is as long as this bound whatever the store's size.
      try {
        this.inbox.backfillSummary(SUMMARY_START_CONVERSATIONS)
      } catch (error) {
        console.error('inbox: the summary could not be built at the start', error)
      }
      // The text index search finds its candidates in (migration 27) is built the same way: a bound here, the rest in the alarm's turns, every search the scan until it is done.
      try {
        this.inbox.backfillSearch(SEARCH_START_ROWS)
      } catch (error) {
        console.error('inbox: the search index could not be built at the start', error)
      }
    })
    // The line the move's check reads in `wrangler tail space`: a moved object keeps running its old Worker's code until it restarts, so the first start under the space's code is
    // the proof it has (the space's runbook for the move, "The restart of the moved object").
    console.log('inbox: the store object started')
    this.inbox = new LeadStore({
      sql,
      transaction: (fn) => ctx.storage.transactionSync(fn),
      now: () => new Date(),
      newId: () => crypto.randomUUID(),
      owner,
      content: bundledContent,
      mailboxPeople: mailboxPeopleOf(bundledInstall),
      zone: bundledInstall.company.timeZone,
      quiet: (rows) => this.rowsRead.addStamped(rows),
    })
    // The VAPID key, checked once here. Unset or not a whole P-256 key, it is null and notifications fail closed: every
    // route says they are not set up, and nothing is sent. In `vite dev` the key is the dev one from .dev.vars, and the
    // push service is a stand-in that calls nothing (src/dev.ts), so dev never reaches Google's.
    const vapid = parseVapidKey(env.INBOX_VAPID_KEY)
    if (!vapid && (env.INBOX_VAPID_KEY ?? '').trim() !== '')
      console.error('INBOX_VAPID_KEY is set but is not a P-256 JWK')
    // The key credentials are sealed under before they reach a statement (packages/workspace/src/credential-vault.ts), checked once here. Unset or malformed, nothing new is kept sealed: connecting a Gmail account and
    // turning notifications on are refused in words, a credential kept before sealing is used as it was, and this object starts as it always did.
    const vault = createCredentialVault(env.SPACE_CREDENTIAL_KEY)
    if (vault.problem !== null) console.error(`inbox: ${vault.problem}`)
    this.notifications = new Notifications({
      store: this.inbox,
      vault,
      push: import.meta.env.DEV ? DEV_PUSH : pushOverFetch((url, init) => fetch(url, init)),
      key: vapid,
      now: () => new Date(),
    })
    // The photos and voice notes the Telegram bridge brings (src/telegram/media.ts): kept in the raw-mail bucket under keys of their own, deleted with a message deleted for everyone.
    // A video is up to 50 MB and comes as a stream: R2 writes a stream only of a known length, so the stream goes through a FixedLengthStream, which also fails the write when the file is not the length it said.
    this.telegramMedia = new TelegramMediaKeeper({
      store: this.inbox,
      bucket: env.RAW ?? NO_BUCKET,
      bounded: (body, length) => {
        const fixed = new FixedLengthStream(length)
        body.pipeTo(fixed.writable).catch(() => undefined)
        return fixed.readable
      },
    })
    // Mail Cloudflare delivers (src/cloudflare/): filed from its kept raw copy, and retried by the alarm when filing fails.
    this.arrivals = new Arrivals({
      store: this.inbox,
      bucket: env.RAW ?? NO_BUCKET,
      mailboxes: declaredMailboxes(env),
      content: bundledContent,
      now: () => new Date(),
      // A message that is filed notifies the owner's devices, as Gmail's does (the rule is src/notify/rule.ts).
      notifications: this.notifications,
      // The spam check: Cloudflare's classifier, on Workers AI (src/cloudflare/spam-check.ts). Unbound (a deploy without it, and `vite dev`,
      // where the binding is remote), nothing is judged and mail is in the Inbox as before.
      // Only where some mailbox of the install has spam questions (src/switches.ts, the install's mailbox content): none, nothing is judged. It is the mailbox's, not the assistant's.
      ai: spamCheckAiFor(
        bundledContent,
        env.AI
          ? { run: (model: string, input: unknown) => env.AI?.run(model as never, input as never) as Promise<unknown> }
          : null,
      ),
      // The Durable Object has one alarm and the Gmail side asks for it too: this one only ever moves it earlier.
      scheduleAlarm: async (at) => {
        const current = await ctx.storage.getAlarm()
        if (current === null || current > at.getTime()) await ctx.storage.setAlarm(at.getTime())
      },
    })
    // The assistant (src/assistant/): drafts a reply when the owner asks in the draft chat, on a key of its own. Nothing on arrival
    // calls it. Without the key there is no model port and a chat turn is refused; in `vite dev` that is the same, so dev never
    // calls the model.
    // The key is read only where the install's `assistant` switch is on: off, there is no model port and the draft chat is refused (the assistant checks the switch itself as well).
    const anthropicKey = assistantKeyFor(bundledInstall, env.ANTHROPIC_API_KEY)
    this.assistant = new Assistant({
      store: this.inbox,
      install: bundledInstall,
      content: bundledContent,
      // The knowledge base is the knowledge app's (packages/knowledge), asked for the conversation's business before the model is: the service
      // binding to its InboxKnowledgeAccess. Absent in `vite dev`, where a chat turn is refused for want of a key anyway.
      knowledge: this.knowledgePort(env),
      model: anthropicKey === '' ? null : modelOverFetch((url, init) => fetch(url, init), anthropicKey),
      now: () => new Date(),
    })
    // The space's five busiest reads, run here whole (src/space-reads.ts): the inbox's part of the space over this object's own calls, so each step is in-process and not a round trip from the Worker. Each read gets a part
    // whose steps are made under it (`run`): a step is named for its own rows, and the read for all of them.
    this.spaceReadsOver = (step) =>
      new SpaceReads(() =>
        createSpaceInbox({
          store: { call: ((method: string, ...a: unknown[]) => step(method, a)) as never },
          install: bundledInstall,
          clients: this.clientsPort(env),
          googleClientId: env.INBOX_GOOGLE_CLIENT_ID,
        }),
      )
    // Point-in-time recovery of this object's own storage (src/restore.ts). Never reached by a request that is not the owner's.
    this.restores = new Restores({
      storage: {
        currentBookmark: () => ctx.storage.getCurrentBookmark(),
        bookmarkForTime: (at) => ctx.storage.getBookmarkForTime(at),
        armRestore: (bookmark) => ctx.storage.onNextSessionRestoreBookmark(bookmark),
        get: (key) => ctx.storage.get(key),
        put: (key, value) => ctx.storage.put(key, value),
        delete: (key) => ctx.storage.delete(key),
        restart: () => ctx.abort('restarting to apply a restore of the store'),
      },
      exclusive: (fn) => ctx.blockConcurrencyWhile(fn),
      bucket: env.RAW ?? null,
      now: () => new Date(),
      newToken: () =>
        Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join(''),
      owner,
    })
    // A new session of this object is where a restore of its history takes effect (src/restore.ts: armed, then the object restarts), and the open pages are told then and at no other start (`Restores.announce` says why).
    // Not waited for: the answer is one list of the bucket, and a start must not wait on it.
    void this.restores.announce(() => sendLive(liveOf(this.env), mailMessage()))
    // The mailboxes on the install's own mail server (src/jmap/room.ts): its own chain and its own wish for the alarm, so the owner's Gmail never waits on the mail server.
    const jmapDeclared = declaredJmap(env)
    const push = pushSettings(env)
    const access =
      (env.JMAP_ACCESS_CLIENT_ID ?? '').trim() !== '' && (env.JMAP_ACCESS_CLIENT_SECRET ?? '').trim() !== ''
        ? { id: (env.JMAP_ACCESS_CLIENT_ID as string).trim(), secret: (env.JMAP_ACCESS_CLIENT_SECRET as string).trim() }
        : null
    this.jmapRoom = new JmapRoom({
      store: this.inbox,
      declared: () => jmapDeclared,
      secret: (name) => {
        const value = (env as unknown as Record<string, unknown>)[name]
        return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
      },
      access: () => access,
      fetch: (url, init) => fetch(url, init),
      now: () => new Date(),
      scheduleAlarm: (at) => {
        this.wanted.jmap = at.getTime()
        return this.armAlarm()
      },
      // The push address the server is told to call: the inbox's public push hostname, which answers this path as well as Gmail's.
      pushOrigin: ((host) => (host === null ? null : `https://${host}`))(
        push.ok ? push.host : bundledInstall.gmailPushHost(),
      ),
      deviceClientId: `${bundledInstall.company.id}-space`,
      newToken: () =>
        Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, '0')).join(''),
      notifications: this.notifications,
    })
    // Google is reached only where the install's `gmail` switch is on and both halves of its app are there (src/switches.ts).
    const googleCredentials = googleCredentialsFor(
      bundledInstall,
      env.INBOX_GOOGLE_CLIENT_ID,
      env.INBOX_GOOGLE_CLIENT_SECRET,
    )
    this.mailroom = new Mailroom({
      store: this.inbox,
      vault,
      // Without both halves there is no Google to talk to, and every Gmail route
      // says so rather than failing somewhere deeper. In `vite dev` (and only there) a
      // stand-in answers instead, so opening and Close work against the seeded store.
      google: googleCredentials
        ? createGoogle({ fetch: (url, init) => fetch(url, init), ...googleCredentials, now: () => Date.now() })
        : import.meta.env.DEV
          ? DEV_GOOGLE
          : null,
      now: () => new Date(),
      // Replaces the alarm, as the Mailroom says it does, but never to a time later than a kept message is owed a filing, or than the mail server's side wants (the board below).
      scheduleAlarm: (at) => {
        this.wanted.gmail = at.getTime()
        return this.armAlarm()
      },
      topicName: (env.GMAIL_TOPIC_NAME ?? '').trim(),
      notifications: this.notifications,
      // Sending as a Cloudflare mailbox. In `vite dev` a stand-in answers (src/dev.ts) and sends nothing.
      cloudflare: {
        sender: import.meta.env.DEV ? DEV_EMAIL : env.EMAIL ? bindingSender(env.EMAIL) : null,
        bucket: env.RAW ?? NO_BUCKET,
      },
      jmap: this.jmapRoom,
    })
    // The sends held for a time (src/scheduled-sends.ts): made at their time by the alarm, through the Mailroom's own send, so every refusal a send has is made then.
    this.scheduled = new ScheduledSends({
      store: this.inbox,
      send: (id, input, actor) => this.mailroom.sendDraft(id, input, actor),
      notify: async (held) => {
        await this.notifications.notifyHeldSend(held)
      },
      now: () => new Date(),
      zone: bundledInstall.company.timeZone,
    })
    this.catchUpOnSummary(ctx)
    this.catchUpOnCalendarMail(ctx)
    this.catchUpOnMailServer(ctx)
    this.catchUpOnScheduledSends(ctx)
    this.catchUpOnBridgeTimers(ctx)
  }

  /**
   * What each side of the one alarm wants: the Gmail Mailroom's and the JMAP room's, each the time it last asked for. The object has ONE alarm and setting it replaces it, so the real alarm is the earliest of the two
   * and of a kept message's filing (`armAlarm`). Without this, the mail server's side asking for a retry in half a minute would replace Gmail's retry in an hour, or the other way round.
   */
  private readonly wanted: { gmail: number | null; jmap: number | null } = { gmail: null, jmap: null }

  /**
   * A time the last alarm run could not finish (`ranFrom` says it was due then and is still here), and the minute it is put off to. Remembered, because the wish is worked out again from the tables each time the alarm
   * is set and read again when it fires: a due time that is still in the table (a send that cannot be made, a timer that cannot be spent) would otherwise be put off by the alarm that ran it and due again at once for the
   * next, and every turn of a summary build or check, which asks for the alarm a moment later, would be a whole alarm.
   */
  private readonly putOff = { scheduled: { ran: 0, until: 0 }, bridges: { ran: 0, until: 0 } }

  /** `due` as the alarm is asked for it: itself, or, when the last run could not finish it, the minute it was put off to. */
  private retried(which: keyof typeof this.putOff, due: number | null, ranFrom?: number): number | null {
    if (due === null) return null
    const held = this.putOff[which]
    if (ranFrom !== undefined && due <= ranFrom) {
      held.ran = ranFrom
      held.until = Date.now() + SCHEDULE_RETRY_MS
      return held.until
    }
    // Due no later than the run that could not finish it, and the minute not over: still put off. One that came due after that run, or after the minute, is asked for at its own time.
    return due <= held.ran && Date.now() < held.until ? held.until : due
  }

  /** Every time the alarm is wanted for something other than the summary (the mail sides, the sends held for a time, the bridges' timers); `ranFrom` as in `armAlarm`. */
  private wishes(ranFrom?: number): number[] {
    const owed = this.inbox.nextOwedAt()
    // The next send held for a time is a wish for the alarm as well, so no other side's setting of it can push it later. After an alarm has RUN (`ranFrom` is when its sends were read), a schedule that was already due then and
    // is still here (the run could not make it, a store error before it was spent) is asked for again in a minute and not at once: a send that cannot be made must not make the alarm spin. One that came due while the alarm
    // was busy was not read by it, and is asked for at its own time, which has passed, so it runs at once. (A time missed by more than an hour is held, not sent, so none waits for ever.)
    const next = this.inbox.nextScheduledSendAt()
    const scheduled = this.retried('scheduled', next === null ? null : Date.parse(next), ranFrom)
    // A scheduled send owed to a bridge is looked at every half minute while there is one, to tell the person if the bridge sends it back.
    const watching = this.inbox.sendWatches().length > 0 ? Date.now() + SEND_WATCH_EVERY_MS : null
    // The bridges' timers (a send never offered, a file owed for a week, a read mark owed for two minutes) wait for no ask: they are run by this alarm, at their time. One that was already due when the alarm ran and is
    // still there (a run that could not finish it) is asked for again in a minute and not at once, as a schedule is, so it cannot make the alarm spin.
    const bridgeDue = this.inbox.nextBridgeTimerAt()
    const bridges = this.retried('bridges', bridgeDue, ranFrom)
    return [
      this.wanted.gmail,
      this.wanted.jmap,
      typeof owed === 'string' ? Date.parse(owed) : typeof owed === 'number' ? owed : null,
      scheduled,
      watching,
      bridges,
    ].filter((t): t is number => typeof t === 'number' && !Number.isNaN(t))
  }

  /**
   * Set the one alarm to the earliest of everything wanted (`wishes`) and the summary's next turn while a build or the daily check is under way. When the summary's turn is the earliest, it is remembered (`summaryArmedAt`):
   * the alarm that fires then is for the summary alone (`alarm`), and does not run the mail sides.
   */
  private armAlarm(ranFrom?: number): Promise<void> {
    const times = this.wishes(ranFrom)
    // The summary's build or daily check, while one is under way, takes its next turn after a pause (`stepSummary`).
    const summary =
      this.inbox.summaryBuilding() || this.inbox.searchWorkOwed() || this.inbox.summaryCheckOwed()
        ? Math.max(Date.now() + SUMMARY_PAUSE_MS, this.summaryRetryAt)
        : null
    this.summaryArmedAt = summary !== null && times.every((x) => x > summary) ? summary : null
    if (summary !== null) times.push(summary)
    return times.length === 0 ? Promise.resolve() : this.ctx.storage.setAlarm(Math.min(...times))
  }

  /**
   * Asks for the alarm when a mailbox on the mail server has anything to do: one declared that has no row yet (the first alarm after a deploy makes it and starts its fill), a fill or a resync under way, a sync owed, or a
   * verification code waiting. The mail server's side of what `catchUpOnCalendarMail` does for Gmail's; a failure is logged and never stops the object starting.
   */
  private catchUpOnMailServer(ctx: DurableObjectState): void {
    ctx.blockConcurrencyWhile(async () => {
      try {
        if (!(await this.jmapRoom.hasJmapWork())) return
        this.wanted.jmap = Date.now()
        await this.armAlarm()
      } catch (error) {
        console.error('inbox: could not ask for the alarm for the mail server mailboxes', error)
      }
    })
  }

  /**
   * Ask for the alarm at `at` unless one is already set for sooner: the one alarm is shared with the Gmail and mail server sides, so a send held for a time may only ever MOVE IT EARLIER, as the arrivals' wish does (`Arrivals`'
   * `scheduleAlarm`), never replace an earlier one that someone else set.
   */
  private async armNoLater(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm()
    if (current === null || current > at) await this.ctx.storage.setAlarm(at)
  }

  /**
   * Asks for the alarm when a send is held for a time: at every start, so a schedule is never left waiting on an alarm that is not there (a restore of the store puts the schedules back, and an alarm is not part of what it
   * restores). Only ever earlier (`armNoLater`). A failure is logged and never stops the object starting.
   */
  private catchUpOnScheduledSends(ctx: DurableObjectState): void {
    ctx.blockConcurrencyWhile(async () => {
      try {
        const next = this.inbox.nextScheduledSendAt()
        if (next !== null) await this.armNoLater(Math.max(Date.parse(next), Date.now()))
        if (this.inbox.sendWatches().length > 0) await this.armNoLater(Date.now() + SEND_WATCH_EVERY_MS)
      } catch (error) {
        console.error('inbox: could not ask for the alarm for the sends held for a time', error)
      }
    })
  }

  /**
   * Asks for the alarm when a bridge has a timer running (`Inbox.nextBridgeTimerAt`): at every start, so a send never offered, a file owed for a week or a read mark owed for two minutes is never left waiting on an alarm
   * that is not there (the alarm is not part of what a restore puts back, and a deploy or an eviction may have taken it). Only ever earlier (`armNoLater`). A failure is logged and never stops the object starting.
   */
  private catchUpOnBridgeTimers(ctx: DurableObjectState): void {
    ctx.blockConcurrencyWhile(async () => {
      try {
        const next = this.inbox.nextBridgeTimerAt()
        if (next !== null) await this.armNoLater(Math.max(next, Date.now()))
      } catch (error) {
        console.error('inbox: could not ask for the alarm for the bridges’ timers', error)
      }
    })
  }

  /**
   * After a call or an alarm that may have written work for a bridge: each bridge the store says it wrote for is nudged on its socket (src/live.ts in the workspace), and the alarm is asked for at the earliest timer the new
   * work started, only ever earlier. Not for the bridge's own work request (`telegramWork` for the Telegram bridge, `textsWork` for the texts bridge; the other bridge IS nudged for what the call took from the shared set), which is the ask itself: what it wrote is in the answer it gives, and a nudge would make the bridge ask again for
   * what it holds. The owed list is always emptied, so a bridge is never nudged later for what an earlier call wrote. Never throws: a nudge lost costs the bridge a late ask, and a failed alarm request is logged.
   */
  private async bridgesWrittenFor(method: string | null): Promise<void> {
    const owed = this.inbox.takeBridgesOwed()
    if (owed.length === 0) return
    // Only the caller's OWN bridge is skipped: the set is shared by every call in flight, so a work call that takes it may hold what another call wrote for the other bridge.
    const own = method === 'telegramWork' ? 'telegram' : method === 'textsWork' ? 'texts' : null
    for (const machine of owed) if (machine !== own) nudgeLive(liveOf(this.env), machine)
    try {
      const next = this.inbox.nextBridgeTimerAt()
      if (next !== null) await this.armNoLater(Math.max(next, Date.now()))
    } catch (error) {
      console.error('inbox: could not ask for the alarm for the bridges’ timers', error)
    }
  }

  /** Asks for the alarm while the summary is still being built (the start made only a bounded part of it), so the rest is made in the alarm's turns. A failure is logged and never stops the object starting. */
  private catchUpOnSummary(ctx: DurableObjectState): void {
    ctx.blockConcurrencyWhile(async () => {
      try {
        if (this.inbox.summaryBuilding() || this.inbox.searchBuilding()) await this.armNoLater(Date.now())
      } catch (error) {
        console.error('inbox: could not ask for the alarm for the summary', error)
      }
    })
  }

  /** When the alarm may next work at the summary after a turn of it failed (`stepSummary`). */
  private summaryRetryAt = 0
  /** The time the alarm was last set for, when that was the summary's turn alone and nothing else is wanted before it. */
  private summaryArmedAt: number | null = null

  /**
   * One turn of the alarm's work at the kept summary: more of its build, or more of the daily check, for about `SUMMARY_TURN_MS` and at least one step, and then the alarm is set again (`armAlarm`) a pause later. The check
   * logs its result as counts when it ends; a check that put something right tells the open pages once, when it ends; a build and a check that found nothing tell nobody. Never throws.
   */
  private stepSummary(): void {
    const began = Date.now()
    // A turn that failed is not tried again for a minute, so a fault in it cannot make the alarm spin.
    if (began < this.summaryRetryAt) return
    try {
      do {
        if (this.inbox.summaryBuilding()) {
          this.inbox.backfillSummary(1_000)
          continue
        }
        if (this.inbox.searchWorkOwed()) {
          // Its own failure: the summary's check goes on being owed, and the index is tried again in a minute (its check is not: the next daily pass begins it again).
          try {
            const found = this.inbox.stepSearch(SEARCH_STEP)
            if (found !== null) console.log(`inbox: search check ${JSON.stringify(found)}`)
          } catch (error) {
            console.error('inbox: the search index could not be built or checked', error)
            this.summaryRetryAt = Date.now() + SCHEDULE_RETRY_MS
            if (!this.inbox.searchBuilding()) this.inbox.endSearchCheck()
            return
          }
          continue
        }
        const found = this.inbox.stepSummaryCheck(500)
        if (found !== null) {
          console.log(`inbox: summary check ${JSON.stringify(found)}`)
          this.inbox.noteSummaryCheck(found)
          // What the check put right changes what a page shows: told once, at the end of the run (a sound store writes nothing and tells nobody). A build tells nobody: what a page reads does not change when it ends.
          if (found.missing + found.stale + found.extra + found.totals + found.holds > 0) mailMoved(this.env)
        }
        if (!this.inbox.summaryCheckOwed()) break
      } while (
        Date.now() - began < SUMMARY_TURN_MS &&
        (this.inbox.summaryBuilding() || this.inbox.searchWorkOwed() || this.inbox.summaryCheckOwed())
      )
    } catch (error) {
      console.error('inbox: the summary could not be built or checked', error)
      this.summaryRetryAt = Date.now() + SCHEDULE_RETRY_MS
      // A check that fails is not tried again until the next daily pass; a build is, a minute later and at every start.
      if (!this.inbox.summaryBuilding()) this.inbox.endSummaryCheck()
    }
  }

  /**
   * Asks for the alarm while the one-time pass over calendar mail stored before the store knew which event a message is about (migration 15)
   * is not done, so a meeting already shown several times is cleaned up as soon as this deploys and not a day later (not the daily pass). The pass is the
   * Mailroom's (`keyStoredCalendarMail`: it reads each candidate again from Gmail, for the headers the store never kept) and the closing of what it finds is
   * the sweep's, both in the alarm. A setting row says it is done, so every later start reads that one row and does nothing: a conversation the owner reopens
   * is never touched by a start. A failure is logged and never stops the object starting.
   */
  private catchUpOnCalendarMail(ctx: DurableObjectState): void {
    ctx.blockConcurrencyWhile(async () => {
      try {
        if (this.inbox.calendarPassDone()) return
        const current = await ctx.storage.getAlarm()
        if (current === null || current > Date.now()) await ctx.storage.setAlarm(Date.now())
      } catch (error) {
        console.error('inbox: could not ask for the pass over stored calendar mail', error)
      }
    })
  }

  /** The Worker's one way in: a store, Mailroom or notifications method by name. See STORE_METHODS, MAIL_METHODS, NOTIFY_METHODS. */
  async call(method: CallName, args: unknown[]): Promise<unknown> {
    return this.run(method, args, null)
  }

  /**
   * One call, from the Worker (`parent` is null) or as a step of a space read that runs here (`parent` is that read's frame). What the steps read is named twice on purpose: a step is a call, named for its own
   * rows (a line ends "a step of <read>"), and a read made of steps is named for all of them together with its own (a line says "in all"), so one read's cost is in one line, and a step under the threshold in the total.
   */
  private async run(method: CallName, args: unknown[], parent: StepFrame | null): Promise<unknown> {
    // The steps of a space read are counted for it: `mine` is its frame, and the steps its part makes are run under it.
    const mine: StepFrame | null = (SPACE_READ_METHODS as readonly string[]).includes(method)
      ? { read: method, claimed: 0 }
      : null
    const reads = mine && this.spaceReadsOver((step, stepArgs) => this.run(step as CallName, stepArgs, mine))
    const readBefore = this.rowsRead.markOwn()
    const wroteBefore = this.rowsRead.markWritten()
    const shownBefore = this.rowsRead.markShown()
    // Once a restore is armed nothing may write: the store is about to be replaced, so the object restarts instead (src/restore.ts).
    // First, and before the method is looked up, so a method added later is covered.
    this.restores.restartIfArmed()
    const surfaces: [readonly string[], object][] = [
      [STORE_METHODS, this.inbox],
      [SPACE_METHODS, this.inbox],
      [LEAD_METHODS, this.inbox],
      [TELEGRAM_METHODS, this.inbox],
      [TEXTS_METHODS, this.inbox],
      [TELEGRAM_MEDIA_METHODS, this.telegramMedia],
      [MAIL_METHODS, this.mailroom],
      [JMAP_METHODS, this.jmapRoom],
      [NOTIFY_METHODS, this.notifications],
      [ARRIVAL_METHODS, this.arrivals],
      [ASSISTANT_METHODS, this.assistant],
      [RESTORE_METHODS, this.restores],
      [SPACE_READ_METHODS, reads ?? {}],
    ]
    const target = surfaces.find(([names]) => names.includes(method))?.[1]
    if (!target) throw new Error(`No such method: ${method}`)
    // The rows this call's own method read, taken the moment the method returns and before any await: calls started together (the menu's nine in one `Promise.all`) all run their methods before any of them
    // continues, so a count taken after the await would hold every call started after this one. A method that returns a promise has work after its first await that cannot be told from another call's, and is counted to its end.
    let own: number | null = null
    try {
      const done = ((target as unknown as Record<string, unknown>)[method] as (...a: unknown[]) => unknown).apply(
        target,
        args,
      )
      if (!(done instanceof Promise)) {
        own = this.rowsRead.ownSince(readBefore)
        this.rowsRead.claim(own)
        // A step that returned at once is part of the read that asked for it: its rows are added to that read's total (a step that waits is already in the read's own rows, which are counted to its end).
        if (parent) parent.claimed += own
      }
      const out = await done
      // A live Telegram push may have marked messages owed (src/store/telegram.ts): hand them on as a Cloudflare arrival's are, after the push is stored. NOT awaited: a slow push service must not
      // hold the bridge's reply until it times out and sends the batch again. The object stays up for the delivery (`waitUntil`), a failure is logged and never touches the push, and an owed mark
      // that is left is delivered, or dropped past the hour, by the next delivery run.
      // A send held for a time asks for the alarm at its time, and only ever earlier than the one that is set.
      if (method === 'scheduleSend' && (out as { ok?: boolean } | null)?.ok === true) {
        const next = this.inbox.nextScheduledSendAt()
        if (next !== null) await this.armNoLater(Date.parse(next))
      }
      // A bridge has reported what became of the sends it was owed: a scheduled send it sent back is told to the person at once, not at the next half minute.
      if (method === 'telegramOutcomes' || method === 'textsOutcomes') {
        this.ctx.waitUntil(
          this.scheduled
            .checkWatches()
            .catch((error) => console.error('scheduled sends: could not look at the watched sends', error)),
        )
      }
      if (method === 'pushTelegram') {
        this.ctx.waitUntil(
          this.notifications
            .deliverOwed()
            .catch((error) => console.error('telegram: could not hand on the notifications owed', error)),
        )
      }
      // A file of a message deleted for everyone, or a picture whose draft went away, is deleted from the bucket after the call that left it; a failure is logged and left for the next sweep.
      if (SWEEPS_FILES_AFTER.has(method)) {
        this.ctx.waitUntil(
          this.telegramMedia
            .sweepTelegramMedia()
            .catch((error) => console.error('telegram: could not sweep the files to delete', error)),
        )
      }
      return out
    } finally {
      // Told AFTER the call, and only when it stored something: a send that failed has stored its failure and tells, a refusal, a push that holds nothing new and a status that changed nothing store nothing and
      // tell nobody (every page that is told reads the menu, the list and the open conversation again). Never before the store has the change (src/live.ts). Calls that overlap each see the other's rows, so a call
      // may tell for rows another stored; one that stored something is never left untold.
      const wrote = this.rowsRead.writtenSince(wroteBefore) > 0
      // What a page shows: a push that brought nothing new stamps its mailbox and nothing else, and tells nobody (`Inbox.stamp`).
      const shown = this.rowsRead.shownSince(shownBefore) > 0
      // The kept summary of every conversation is brought up to date by the call that wrote, so a page that is told and reads again (and every read after) finds it settled and writes nothing (src/store/summary.ts). A failure
      // is logged and never fails the call: the next read settles it first, as every read does. A call that wrote only stamps (a bridge's check-in, a push that brought nothing: `Inbox.stamp`) tells no page, so no page is
      // about to read the summary and it is not settled here: the two statements of looking for a mark cost every quiet ask of a bridge, and the next read settles whatever a stamp marked, as every read does.
      if (wrote && shown) this.settleSummary()
      if (changesMail(method) && shown) mailMoved(this.env)
      // A bridge this call wrote work for is nudged, after the work is stored (the output gate holds the frame until it is).
      await this.bridgesWrittenFor(method)
      if (mine) logTotalIfHeavy(`call ${method}`, this.rowsRead.ownSince(readBefore) + mine.claimed)
      else if (parent) logStepIfHeavy(`call ${method}`, parent.read, own ?? this.rowsRead.ownSince(readBefore))
      else logIfHeavy(`call ${method}`, own ?? this.rowsRead.ownSince(readBefore))
      if (method === 'runDaily') {
        // The browsers' keys kept before sealing are sealed in the day's pass (the Gmail tokens are the Mailroom's first step of it). A failure is logged and never fails the pass.
        await this.notifications
          .sealStoredDevices()
          .catch((error) => console.error('inbox: could not seal the stored device keys', error))
        this.logTableCounts()
        // The daily check of the kept summary is run in the alarm's turns, a bounded step at a time (`stepSummary`).
        this.beginSummaryCheck()
      }
    }
  }

  /** Settle the conversations a write marked (`SummaryKeeper.settle`). Never throws. */
  private settleSummary(): void {
    try {
      this.inbox.settleSummary()
    } catch (error) {
      console.error('inbox: the summary could not be settled after a write', error)
    }
  }

  /**
   * Once a day, in the daily pass: begins the check of the kept summary, its parts and the menu's totals against the messages and the people, and of the lists' facts and the menu's counts against the fold and the old way (`stepSummary` runs
   * it, in the alarm's turns; what differs is put right, and the counts are logged under names: a store that is right says zeros). Counts only. A failure is logged and never fails the pass.
   */
  private beginSummaryCheck(): void {
    try {
      this.inbox.startSummaryCheck()
      this.inbox.startSearchCheck()
      void this.armNoLater(Date.now()).catch((error) =>
        console.error('inbox: could not ask for the alarm for the summary check', error),
      )
    } catch (error) {
      console.error('inbox: the summary could not be checked', error)
    }
  }

  /**
   * Once a day, in the daily pass: how many rows each table holds (src/counts.ts), as one line of numbers under names, so the sizes behind every estimate of what the object reads are read and not assumed. Read through
   * the object's own SQL and not the metered one, so the pass is not named for reading its own tables. A failure is logged and never fails the pass.
   */
  private logTableCounts(): void {
    try {
      console.log(`inbox: table counts ${JSON.stringify(countInbox(this.ctx.storage.sql))}`)
    } catch (error) {
      console.error('inbox: the table counts could not be read', error)
    }
  }

  /**
   * The knowledge app as the assistant is given it. Where the knowledge app is a Worker of its own it is the service binding `KNOWLEDGE` to that Worker's `InboxKnowledgeAccess`; in the space,
   * where `KNOWLEDGE` is the knowledge store's own class, the space's subclass (packages/space/src/inbox-do.ts) asks the store in-process instead. A method and not an `env` check, because
   * a service binding answers to any property name and cannot be told from a namespace by its shape.
   */
  protected knowledgePort(env: Env): Env['KNOWLEDGE'] {
    return env.KNOWLEDGE
  }

  /**
   * The Clients part's inbox face, for the space's reads run here (src/space-reads.ts). The Worker hands its part the face it made over the Clients store (`CLIENT_LIST`); this object's environment is the Worker's
   * bindings and not that object, so the space's subclass (packages/space/src/inbox-do.ts) makes the face over the Clients store itself. Absent, Clients show by number, as in the Worker's part without them.
   */
  protected clientsPort(env: Env): Env['CLIENT_LIST'] {
    return env.CLIENT_LIST
  }

  // THE OPERATOR'S THREE, for a move of this class between Workers. Like `call` they are meant for the Workers that own or bind
  // the class alone, and the only caller that reaches them for a person is the space's owner-only routes (packages/inbox/src/space-operator.ts). They touch no message, draft or contact.
  // test/worker-exports.test.ts pins this class's methods.

  /** Cloudflare's bookmark of this object's history now: what a restore goes back to. */
  bookmark(): Promise<string> {
    return this.ctx.storage.getCurrentBookmark()
  }

  /** How many rows each counted table holds (src/counts.ts): numbers under names, read before and after a move. */
  counts(): Record<string, number> {
    return countInbox(this.ctx.storage.sql)
  }

  /**
   * Drop this object's in-memory state; its next call starts it afresh under the code and env of the Worker that owns the class. The caller sees an error (the object was reset under it),
   * which is the answer. An abort like this is how an object is moved onto its new Worker's code.
   */
  restart(): void {
    this.ctx.abort('restarted on the owner’s word')
  }

  /**
   * `vite dev` only: fill the local store with synthetic conversations (src/dev.ts), after emptying it
   * when `reset` is true. In a build `import.meta.env.DEV` is false, this does nothing, and the module
   * is not in the bundle.
   */
  async devSeed(reset: boolean): Promise<string> {
    if (!import.meta.env.DEV) return 'Not available.'
    const { seedDevInbox } = await import('./dev')
    if (this.inbox.gmailMailboxes().length > 0) {
      if (!reset) return 'The store already holds a mailbox. POST /__dev/seed?reset=1 empties it first.'
      await this.ctx.storage.deleteAll()
      migrate(this.ctx.storage.sql)
    }
    seedDevInbox(this.inbox, this.ctx.storage.sql)
    return 'Seeded.'
  }

  /**
   * `vite dev` only: a reply arrives on a seeded conversation (src/dev.ts), stored as the sync stores mail, so it is
   * put to the notification rule, and what it owes is handed to the dev push service, which logs and sends nothing.
   */
  async devArrive(thread: string): Promise<string> {
    if (!import.meta.env.DEV) return 'Not available.'
    const { arriveDevMessage } = await import('./dev')
    const said = arriveDevMessage(this.inbox, thread)
    await this.notifications.deliverOwed()
    return said
  }

  /**
   * Whatever is owed: a kept message the inbox has not filed yet (first, and a failure there never stops the rest), then
   * whatever is owed to Gmail: a push, a sync someone asked for, a fill, or a retry after a failure.
   */
  override async alarm(): Promise<void> {
    this.restores.restartIfArmed()
    // An alarm set for the summary's turn alone (nothing else is wanted yet) does the summary's turn and nothing else: no mail server session, no folders request, no sweep of the bridges' timers for a build or a check.
    const now = Date.now()
    if (this.summaryArmedAt !== null && now >= this.summaryArmedAt && !this.wishes().some((t) => t <= now + 1_000)) {
      this.summaryArmedAt = null
      this.stepSummary()
      await this.armAlarm()
      return
    }
    // A turn of the summary's build or daily check, first and bounded: the mail below is not made to wait for more than `SUMMARY_TURN_MS` of it. Before the marks of what this alarm writes, so a build's rows are not
    // told to the pages as mail that moved (a build changes no answer).
    this.stepSummary()
    const readBefore = this.rowsRead.markOwn()
    const shownBefore = this.rowsRead.markShown()
    try {
      await this.arrivals.runOwed()
    } catch (error) {
      console.error('filing kept messages failed', error)
    }
    // The bridges' timers (a send never offered goes back to a draft, a file owed for a week is given up, a read mark owed past its window is dropped), which the bridges' asks also run: a bridge that asks once a minute, or
    // is down, leaves none of them undone. A failure is its own and stops nothing else.
    try {
      this.inbox.expireBridgeTimers()
    } catch (error) {
      console.error('the bridges’ timers failed', error)
    }
    // When the sends held for a time were read (see `armAlarm`).
    let ranFrom: number | undefined
    // Gmail first: the owner's own mail never waits on a model, or on the mail server.
    let gmailFailed = false
    let gmailFailure: unknown = null
    try {
      // Gmail's side runs unless it asked for a LATER time (a retry after a failure) and this alarm is only the mail server's: it is then left to wait for its own.
      if (this.wanted.gmail === null || this.wanted.gmail <= Date.now() + 1_000) {
        this.wanted.gmail = null
        try {
          await this.mailroom.runAlarm()
        } catch (error) {
          // Gmail's failure is kept and thrown AFTER the mail server's mailboxes have had their turn: it still fails the alarm as it always did (the runtime retries it), but it no longer takes the mail server's pass with it,
          // which would otherwise be skipped by every retry for as long as Gmail keeps failing.
          gmailFailed = true
          gmailFailure = error
        }
      }
      // Then the mailboxes on the mail server (src/jmap/room.ts). A failure there is its own and never reaches Gmail's.
      this.wanted.jmap = null
      try {
        await this.jmapRoom.runAlarm()
      } catch (error) {
        console.error('the mail server mailboxes failed', error)
      }
      // Last, the sends held for a time whose time has come (src/scheduled-sends.ts), after what arrived has been filed and synced, so each is judged against what is true now. It never throws.
      ranFrom = Date.now()
      await this.scheduled.runDue()
    } finally {
      // The alarm is where a push's sync and a Cloudflare filing retry store mail (and where a failed account's state is written): the pages read again, if it stored anything (an alarm that found nothing owed tells nobody).
      if (this.rowsRead.shownSince(shownBefore) > 0) mailMoved(this.env)
      // A send held for a time that was made now is owed to a bridge, which is nudged to take it (the alarm is re-set just below, so only the nudge is done here).
      for (const machine of this.inbox.takeBridgesOwed()) nudgeLive(liveOf(this.env), machine)
      // The alarm that fired is spent: whatever either side still wants (a retry that is not yet due) is set again.
      try {
        await this.armAlarm(ranFrom)
      } finally {
        logIfHeavy('alarm', this.rowsRead.ownSince(readBefore))
      }
    }
    if (gmailFailed) throw gmailFailure
  }
}
