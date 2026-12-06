import { CredentialError, type CredentialVault } from '@space/workspace'
import { noCredentialKey, onlyOwnerNotifications } from '../owner-words'
import { canSee, type MailScope } from '../queue'
import type { HeldSend } from '../scheduled-sends'
import type { DeviceWithKeys, MailStore, OwedNotification } from '../store/mail'
import { personKey } from '../store/people'
import { fail, ok, type Result } from '../store/store'
import {
  type DeliveryOutcome,
  type Device,
  isAgent,
  NOTIFICATIONS_NOT_SET_UP,
  type NotificationPayload,
  type NotificationSettings,
} from '../types'
import { bytesOf } from './base64url'
import { checkDevice, deviceLabel, isPushEndpoint } from './device'
import {
  bookingPayload,
  COLLAPSE_AFTER,
  fresh,
  heldSendPayload,
  leadPayload,
  messagePayload,
  NOTIFY_WINDOW_S,
  summaryPayload,
  testPayload,
} from './rule'
import { encryptPayload, type VapidKey, type VapidTokens, vapidAuthorization } from './webpush'

/**
 * Notifications, from the Worker's side: turning devices on and off for Settings, the test notification, and handing
 * the notifications the sync marked owed to every device. Which mail is owed one is decided elsewhere (src/notify/rule.ts, asked by the store as mail is stored); this
 * only delivers. Why delivery is one attempt, why it fails closed with no key, and what replacing the key does are
 * in the inbox's ADR 0001.
 *
 * The push service is a port shaped like the Gmail module: `fetch` in production, with a timeout, because delivery
 * runs inside the Mailroom's one-at-a-time chain and a push service that never answers must not hold up the next sync;
 * a fake in tests; and in `vite dev` a stand-in that answers 201 and calls nothing (src/dev.ts). What an answer means
 * is decided in ONE place, `outcomeOf`. The log names the message's id, the device's id and the outcome, never the
 * sender or the subject.
 */

/** One request to a push service. Throws when there is no answer at all. */
export interface PushPort {
  send(endpoint: string, init: { headers: Record<string, string>; body: Uint8Array }): Promise<{ status: number }>
}

/** How long a request to a push service may take before it counts as no answer. */
export const PUSH_TIMEOUT_MS = 10_000

/** The push service over `fetch`: one POST, and its status; a request past `timeoutMs` is aborted (no answer). */
export function pushOverFetch(
  send: (url: string, init: RequestInit) => Promise<Response>,
  timeoutMs = PUSH_TIMEOUT_MS,
): PushPort {
  return {
    async send(endpoint, init) {
      const res = await send(endpoint, {
        method: 'POST',
        headers: init.headers,
        body: init.body as BodyInit,
        signal: AbortSignal.timeout(timeoutMs),
      })
      // Read and discarded, so the connection is released; what the service says is in the status.
      await res.arrayBuffer().catch(() => undefined)
      return { status: res.status }
    },
  }
}

/** How long a push service keeps a notification for a device that is off: the freshness window, one constant. */
export const PUSH_TTL_S = NOTIFY_WINDOW_S

/** How far back Settings counts the notifications sent and dropped. */
const WEEK_MS = 7 * 24 * 60 * 60 * 1000

/**
 * What a push service's answer means, in one place:
 *   201 or 202 (any 2xx): delivered;
 *   404 or 410: gone, the browser dropped this device (uninstalled, site data cleared, permission taken back);
 *   400, 401 or 403: refused, most often a key that is not the one the device turned on with;
 *   413: too large, which the length limits make impossible;
 *   429, a 5xx, anything else, or no answer: failed.
 */
export function outcomeOf(status: number | null): DeliveryOutcome {
  if (status === null) return 'failed'
  if (status >= 200 && status < 300) return 'delivered'
  if (status === 404 || status === 410) return 'gone'
  if (status === 400 || status === 401 || status === 403) return 'refused'
  if (status === 413) return 'too-large'
  return 'failed'
}

/** What a device's last failure says in Settings. */
function failureText(outcome: DeliveryOutcome, status: number | null): string {
  if (outcome === 'refused')
    return `The push service refused the notification (${status}). Turn notifications on again on this device.`
  if (outcome === 'too-large') return `The push service said the notification was too large (${status}).`
  if (status === null) return 'The push service did not answer.'
  return `The push service did not take the notification (${status}).`
}

/** What a device's two keys are sealed FOR (the associated data of each seal): the push address that names the device's row, so keys copied into another device's row do not open there. */
export const devicePlace = (endpoint: string, key: 'p256dh' | 'auth'): string => `push-device-${key}|${endpoint}`

export interface NotificationsPorts {
  store: MailStore
  /**
   * What a device's keys are sealed with before they reach a statement and opened with after they are read (a statement's span keeps its bound values when Workers tracing is on). The push address itself is not a
   * credential: the push service takes a notification only with a signature from the VAPID key, which is a Worker secret and in no statement. No key: a device is not added (notifications cannot be turned on), and
   * keys kept before sealing are used as they were.
   */
  vault: CredentialVault
  push: PushPort
  /** Null when the Worker has no key: then every route is 503 and nothing is sent. */
  key: VapidKey | null
  now: () => Date
}

export class Notifications {
  /** Keys opened in this object's life, by the device and the sealed text they were opened from (a changed row is another text, and a moved one another device, so each misses): one open for each key however many notifications go to the device. Memory only. */
  private readonly opened = new Map<string, string>()

  constructor(private readonly ports: NotificationsPorts) {}

  /**
   * A device's two keys, ready to encrypt to: opened if sealed. Keys kept before sealing are used as they are and SEALED NOW (`keepSealedDeviceKeys` binds the sealed text and the device's id, never a key). Refuses, in
   * words (`CredentialError`), keys sealed under a key this Worker does not hold.
   */
  private async keysOf(device: DeviceWithKeys): Promise<{ p256dh: string; auth: string }> {
    const open = async (stored: string, key: 'p256dh' | 'auth'): Promise<{ value: string; legacy: boolean }> => {
      // By the device too: the same sealed text in another device's row is another question, and it is not answered from here.
      const held = this.opened.get(`${device.endpoint}\n${stored}`)
      if (held !== undefined) return { value: held, legacy: false }
      const found = await this.ports.vault.open(stored, devicePlace(device.endpoint, key))
      if (!found.legacy) this.opened.set(`${device.endpoint}\n${stored}`, found.value)
      return found
    }
    const [p256dh, auth] = [await open(device.p256dh, 'p256dh'), await open(device.auth, 'auth')]
    if (p256dh.legacy || auth.legacy) await this.sealStoredDevice(device, p256dh.value, auth.value)
    return { p256dh: p256dh.value, auth: auth.value }
  }

  /** Seal a device's keys that were kept as they came and write them back. Without a key they stay as they were (the device works); a failure is logged and the next delivery tries again. */
  private async sealStoredDevice(device: DeviceWithKeys, p256dh: string, auth: string): Promise<void> {
    if (!this.ports.vault.keyed) return
    try {
      this.ports.store.keepSealedDeviceKeys(
        device.id,
        await this.ports.vault.seal(p256dh, devicePlace(device.endpoint, 'p256dh')),
        await this.ports.vault.seal(auth, devicePlace(device.endpoint, 'auth')),
      )
    } catch (error) {
      console.error(`notify: could not seal the keys of device ${device.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Seals the keys of every device that was added before keys were sealed, without waiting for a notification to go to it: a step of the daily pass. Opens nothing that is already sealed. Answers how many devices. */
  async sealStoredDevices(): Promise<number> {
    if (!this.ports.vault.keyed) return 0
    let sealed = 0
    for (const device of this.ports.store.deviceKeys()) {
      if (this.ports.vault.isSealed(device.p256dh) && this.ports.vault.isSealed(device.auth)) continue
      await this.sealStoredDevice(device, device.p256dh, device.auth)
      sealed += 1
    }
    return sealed
  }

  /** Settings' Notifications section: the public key a browser turns notifications on with, and every device. */
  notificationSettings(actor: string): Result<NotificationSettings> {
    if (isAgent(actor)) return fail(403, onlyOwnerNotifications(this.ports.store.owner.name))
    if (!this.ports.key) return fail(503, NOTIFICATIONS_NOT_SET_UP)
    const since = new Date(this.ports.now().getTime() - WEEK_MS).toISOString()
    // A person's own devices, and the week's numbers over the mail they may see.
    return ok({
      publicKey: this.ports.key.publicKey,
      devices: this.ports.store.listDevices(actor),
      week: this.ports.store.notifiedSince(since, this.ports.store.mailScope(actor)),
    })
  }

  /** A browser turned notifications on: the device as it hands it over, checked, added or updated by its push address. */
  async addDevice(body: Record<string, unknown>, userAgent: string | null, actor: string): Promise<Result<Device>> {
    if (isAgent(actor)) return fail(403, onlyOwnerNotifications(this.ports.store.owner.name))
    if (!this.ports.key) return fail(503, NOTIFICATIONS_NOT_SET_UP)
    const checked = checkDevice(body)
    if (!checked.ok) return fail(422, checked.error)
    // The keys are sealed BEFORE the store is asked (a transaction is synchronous and sealing is not), so what the store binds is the sealed text.
    if (!this.ports.vault.keyed) return fail(503, noCredentialKey('notifications cannot be turned on', this.ports.vault.problem))
    const { endpoint, p256dh, auth } = checked.value
    return this.ports.store.addDevice(
      {
        endpoint,
        p256dh: await this.ports.vault.seal(p256dh, devicePlace(endpoint, 'p256dh')),
        auth: await this.ports.vault.seal(auth, devicePlace(endpoint, 'auth')),
        label: deviceLabel(userAgent),
      },
      actor,
    )
  }

  removeDevice(id: string, actor: string): Result<{ id: string }> {
    if (isAgent(actor)) return fail(403, onlyOwnerNotifications(this.ports.store.owner.name))
    if (!this.ports.key) return fail(503, NOTIFICATIONS_NOT_SET_UP)
    return this.ports.store.removeDevice(id, actor)
  }

  /** The test notification, to one device, now: not through the owed marks. Answers what the push service said. */
  async sendTestNotification(
    id: string,
    actor: string,
  ): Promise<Result<{ outcome: DeliveryOutcome; status: number | null }>> {
    if (isAgent(actor)) return fail(403, onlyOwnerNotifications(this.ports.store.owner.name))
    const key = this.ports.key
    if (!key) return fail(503, NOTIFICATIONS_NOT_SET_UP)
    const device = this.ports.store.deviceWithKeys(id)
    // A device is its person's: someone else's is not told apart from one that is not there.
    if (!device || device.owner !== personKey(actor)) return fail(404, 'No such device.')
    return ok(await this.deliverTo(key, device, testPayload(this.ports.now(), this.ports.store.owner.company)))
  }

  /**
   * A new lead, or one more request on an open one, told now to the devices of the people who may see the leads' mailbox (`canSee` over its id, for the person each device is for): not through the owed
   * marks, which are a message's. Answers how many devices were handed it. With no key nothing is sent. `mailboxId` is the store's row of the leads' mailbox (`LeadStore.leadsMailboxId`, the row every lead
   * read is cut by); null while no mail has made it, and then only the owner's devices are told, as only the owner sees those leads (src/store/leads.ts).
   */
  async notifyLead(lead: {
    leadId: string
    requests: number
    mailboxId: string | null
    title: string
    body: string
    at: string
  }): Promise<{ handed: number }> {
    const key = this.ports.key
    if (!key) return { handed: 0 }
    const mailboxId = lead.mailboxId
    const scopes = new Map<string, MailScope>()
    const devices = this.ports.store.deviceKeys().filter((d) => {
      const scope = scopes.get(d.owner) ?? this.ports.store.mailScope(d.owner)
      scopes.set(d.owner, scope)
      return canSee(scope, mailboxId)
    })
    const payload = leadPayload(lead)
    for (const device of devices) await this.deliverTo(key, device, payload)
    console.log(`notify: lead ${lead.leadId} handed to ${devices.length} device(s)`)
    return { handed: devices.length }
  }

  /**
   * A scheduled send that was held and not made (src/scheduled-sends.ts), told now to the devices of the person it was scheduled by (the owner, for a send Claude scheduled), if they may see the mailbox it goes from: not through
   * the owed marks, which are a message's. Answers how many devices were handed it. With no key nothing is sent. The draft's note is on its card either way.
   */
  async notifyHeldSend(held: HeldSend): Promise<{ handed: number }> {
    const key = this.ports.key
    if (!key) return { handed: 0 }
    const scope = this.ports.store.mailScope(held.forActor)
    const devices = this.ports.store
      .deviceKeys()
      .filter((d) => d.owner === personKey(held.forActor) && canSee(scope, held.mailboxId))
    const payload = heldSendPayload(held)
    for (const device of devices) await this.deliverTo(key, device, payload)
    console.log(`notify: a held send of ${held.draftId} handed to ${devices.length} device(s)`)
    return { handed: devices.length }
  }

  /**
   * A booking a visitor made on one of the owner's booking links (the space's ADR 0025), told now to the owner's devices and to no one else's: the calendar is the owner's (`canSee` over no mailbox is true for the owner alone, as for a lead in a
   * mailbox no mail has reached). Not through the owed marks, which are a message's. Answers how many devices were handed it. With no key nothing is sent.
   */
  async notifyBooking(b: { bookingId: string; title: string; body: string; at: string }): Promise<{ handed: number }> {
    const key = this.ports.key
    if (!key) return { handed: 0 }
    const scopes = new Map<string, MailScope>()
    const devices = this.ports.store.deviceKeys().filter((d) => {
      const scope = scopes.get(d.owner) ?? this.ports.store.mailScope(d.owner)
      scopes.set(d.owner, scope)
      return canSee(scope, null)
    })
    const payload = bookingPayload(b)
    for (const device of devices) await this.deliverTo(key, device, payload)
    console.log(`notify: booking ${b.bookingId} handed to ${devices.length} device(s)`)
    return { handed: devices.length }
  }

  /**
   * Hand every owed notification on. One past the hour, or with no key or no device to go to, is marked dropped. Of
   * the rest, up to COLLAPSE_AFTER go to every device one by one; more than that go as ONE summary to every device
   * (so a burst is one buzz, not a pile), and every one of them is marked sent, so none is sent on its own later.
   *
   * A notification goes only to the devices of people who may see its mail (the inbox's ADR 0004: `canSee`, src/queue.ts, over the mailbox of the message, for the
   * person each device is for), so a device is told of the mail of its person's mailboxes and no other. The devices owed the same notifications (all of them, where one person is on every mailbox, as the owner is
   * where the owner is on all of them) are handled together; a device with a different set is handed its own, and a notification is marked sent once every device that was owed it has been handed it.
   */
  async deliverOwed(): Promise<void> {
    // One delivery at a time. Two callers (the Gmail sync's, and a business mailbox's arrival) can reach this while the Durable Object is
    // waiting on a push service, and both would read the same owed list before either marked one sent: a double notification.
    const run = this.delivering.then(() => this.deliverOwedNow())
    this.delivering = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private delivering: Promise<void> = Promise.resolve()

  /** The tokens signed so far, so a push service is not sent a new one for every notification (webpush.ts `VAPID_REUSE_S`). */
  private readonly vapidTokens: VapidTokens = new Map()

  /** Whether a device's person may see a notification's mail (`canSee`, src/queue.ts, over the mailbox of its message): what each person may see is asked of the store once per person, and each message's mailbox once. */
  private audienceOf(owed: readonly OwedNotification[]): (device: DeviceWithKeys, n: OwedNotification) => boolean {
    const scopes = new Map<string, MailScope>()
    const scopeOf = (person: string): MailScope => {
      const held = scopes.get(person) ?? this.ports.store.mailScope(person)
      scopes.set(person, held)
      return held
    }
    const mailboxes = new Map(
      owed.map((n) => [n.messageId, this.ports.store.mailboxOfMessage(n.messageId)?.mailboxId ?? null] as const),
    )
    return (device, n) => canSee(scopeOf(device.owner), mailboxes.get(n.messageId) ?? null)
  }

  /** The devices owed the same notifications, together, each group with what it is owed: all the devices of one person, or of several who may see the same mail. */
  private groupByAudience(
    devices: readonly DeviceWithKeys[],
    due: readonly OwedNotification[],
    seenBy: (device: DeviceWithKeys, n: OwedNotification) => boolean,
  ): { devices: DeviceWithKeys[]; owed: OwedNotification[] }[] {
    const groups = new Map<string, { devices: DeviceWithKeys[]; owed: OwedNotification[] }>()
    for (const device of devices) {
      const mine = due.filter((n) => seenBy(device, n))
      if (mine.length === 0) continue
      const signature = mine.map((n) => n.messageId).join(',')
      const group = groups.get(signature) ?? { devices: [], owed: mine }
      group.devices.push(device)
      groups.set(signature, group)
    }
    return [...groups.values()]
  }

  private async deliverOwedNow(): Promise<void> {
    const owed = this.ports.store.owedNotifications()
    if (owed.length === 0) return
    const key = this.ports.key
    const now = this.ports.now()
    const devices = key ? this.ports.store.deviceKeys() : []
    const seenBy = this.audienceOf(owed)
    const due = owed.filter((n) => {
      const anyone = devices.some((d) => seenBy(d, n))
      if (key && anyone && fresh(n.receivedAt, now)) return true
      this.ports.store.markNotified(n.messageId, 'dropped')
      console.warn(
        `notify: message ${n.messageId} dropped (${!key ? 'no key' : !anyone ? 'no device' : 'past the hour'})`,
      )
      return false
    })
    if (!key || due.length === 0) return
    const groups = this.groupByAudience(devices, due, seenBy)
    // A notification is marked sent once the last group that was owed it has been handed it.
    const waiting = new Map<string, number>()
    for (const group of groups)
      for (const n of group.owed) waiting.set(n.messageId, (waiting.get(n.messageId) ?? 0) + 1)
    const handed = (n: OwedNotification): void => {
      const left = (waiting.get(n.messageId) ?? 1) - 1
      waiting.set(n.messageId, left)
      if (left === 0) this.ports.store.markNotified(n.messageId, 'sent')
    }
    for (const group of groups) await this.deliverGroup(key, group, now, handed)
  }

  /**
   * One group of devices is handed what it is owed. EVERY DEVICE IS THE SPACE'S (the inbox's own installed app is gone): one payload per notification, and a tap opens the
   * conversation in the space (rule.ts `messagePayload`); more than COLLAPSE_AFTER are one summary, which has no conversation. A device the push service says is gone is not sent the rest.
   */
  private async deliverGroup(
    key: VapidKey,
    group: { devices: DeviceWithKeys[]; owed: OwedNotification[] },
    now: Date,
    handed: (n: OwedNotification) => void,
  ): Promise<void> {
    let reach = group.devices
    const collapsed = group.owed.length > COLLAPSE_AFTER
    const payloads = collapsed ? [summaryPayload(group.owed, now)] : group.owed.map((n) => messagePayload(n))
    for (const payload of payloads) {
      const gone = new Set<string>()
      for (const device of reach) {
        if ((await this.deliverTo(key, device, payload)).outcome === 'gone') gone.add(device.id)
      }
      reach = reach.filter((d) => !gone.has(d.id))
      for (const n of group.owed) if (payload.kind === 'summary' || n.messageId === payload.messageId) handed(n)
    }
  }

  /** One request to one device, its answer recorded on the device. Never throws. */
  private async deliverTo(
    key: VapidKey,
    device: DeviceWithKeys,
    payload: NotificationPayload,
  ): Promise<{ outcome: DeliveryOutcome; status: number | null }> {
    let status: number | null = null
    let detail: string
    // What Settings says when the keys could not be opened: the key's own sentence, not "the push service did not answer".
    let keyProblem: string | null = null
    try {
      // Checked when the device was added; checked again here, so nothing can make the Worker call another address.
      if (!isPushEndpoint(device.endpoint)) throw new Error('not a push service')
      const keys = await this.keysOf(device)
      const uaPublic = bytesOf(keys.p256dh)
      const authSecret = bytesOf(keys.auth)
      if (!uaPublic || !authSecret) throw new Error('the device keys are unreadable')
      const body = await encryptPayload({
        plaintext: new TextEncoder().encode(JSON.stringify(payload)),
        uaPublic,
        authSecret,
      })
      const answer = await this.ports.push.send(device.endpoint, {
        headers: {
          Authorization: await vapidAuthorization(
            key,
            device.endpoint,
            this.ports.now().getTime(),
            this.ports.store.owner.spaceOrigin,
            this.vapidTokens,
          ),
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          TTL: String(PUSH_TTL_S),
          // So a phone delivers it promptly when idle (Android's Doze, Apple's power-saving: both push services take this header). No Topic header: a Topic is readable by the push service.
          Urgency: 'high',
        },
        body,
      })
      status = answer.status
      detail = `status ${status}`
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error)
      if (error instanceof CredentialError) keyProblem = error.message
    }
    const outcome = outcomeOf(status)
    const log = `notify: message ${payload.messageId} to device ${device.id}: ${outcome} (${detail})`
    if (outcome === 'too-large') console.error(`${log}: a bug, the payload's limits should make this impossible`)
    else if (outcome !== 'delivered') console.warn(log)
    this.ports.store.recordDelivery(
      device.id,
      outcome,
      outcome === 'delivered' || outcome === 'gone' ? detail : (keyProblem ?? failureText(outcome, status)),
    )
    return { outcome, status }
  }
}
