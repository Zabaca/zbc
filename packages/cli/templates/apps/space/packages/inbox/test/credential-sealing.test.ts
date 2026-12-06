import { describe, expect, test } from 'bun:test'
import { CALENDAR_EVENTS_SCOPE, CALENDAR_READONLY_SCOPE, createCredentialVault } from '@space/workspace'
import { GMAIL_SCOPE } from '../src/gmail/google'
import { Mailroom } from '../src/gmail/mailroom'
import { asHttp, harness, T0 } from '../test-support/harness'
import { OWNER_EMAIL } from '../test-support/owner'
import { decrypt, newDevice, type TestDevice } from '../test-support/push-device'

/**
 * A CREDENTIAL IS SEALED BEFORE IT REACHES A STATEMENT. With Workers tracing on, a statement's span keeps its bound values, so the Gmail refresh token and a browser's push keys are stored sealed
 * (packages/workspace/src/credential-vault.ts) and opened after they are read. What is proved here, over the real store, Mailroom and Notifications and a Google and a push service that can fail:
 *
 *   - the row of a connected account holds sealed text and nothing anywhere in the stored database holds the token, while Google is given the token itself, at connect, at the daily renewal and at every sync;
 *   - every statement of every one of these runs is watched for the credentials the fakes handed out (`@space/workspace/credential-guard`, called by the store's SQLite stand-in), so a statement that bound one
 *     would fail the test that ran it: the proof is the whole run, not the lines that say so;
 *   - rows written before sealing existed are used as they are, and are sealed by the day's pass, by their first use or by a notification to the device, with a write that binds only the sealed text and the row's id;
 *   - with no key the store still starts and works for what was never sealed, and the three things that would keep a credential are refused in words (connecting an account, turning notifications on) or say why (a
 *     sealed token cannot be opened); and a sealed value moved into another row does not open there.
 *
 * What this cannot show is Cloudflare's tracing itself. What a span of a statement keeps was measured on workerd, where it holds the text and the NUMBER of bindings and no bound value and no result row, and not on Cloudflare's service (docs/install.md, "What traces keep"): this is the guard that no credential is bound or written in a statement's text whichever is true.
 */

type H = ReturnType<typeof harness>
const WITH_CALENDAR = [GMAIL_SCOPE, 'openid', 'email', CALENDAR_READONLY_SCOPE, CALENDAR_EVENTS_SCOPE]
const SEALED = /^seal1\./

const stored = (h: H, address = 'tessa@northfield.example') => {
  const row = h.inbox.mailboxRowAt(address)
  if (!row) throw new Error(`no mailbox ${address}`)
  return row
}

/** Whether a string is anywhere in the database file: a table, an index, the text index, a freed page. */
const inDatabase = (h: H, text: string): boolean => Buffer.from(h.db.serialize()).includes(text)

async function connected(options: Parameters<typeof harness>[1] = {}) {
  const h = harness({}, options)
  // Mail's permission and the calendar's, so the calendar can ask for an access token too.
  h.google.grant = { refreshToken: 'refresh-token-1', scopes: [GMAIL_SCOPE, 'openid', 'email', CALENDAR_READONLY_SCOPE, CALENDAR_EVENTS_SCOPE] }
  h.google.mailbox.add({ id: 'm1', threadId: 't1', from: 'Dana Smith <dana@example.com>', subject: 'Quote', at: T0 })
  expect((await h.connect()).ok).toBe(true)
  await h.drain()
  return h
}

describe('a Gmail account', () => {
  test('is kept sealed: its row holds sealed text, the database holds no copy of the token, and Google is given the token itself', async () => {
    const h = await connected()
    const row = stored(h)
    expect(row.refreshToken).toMatch(SEALED)
    expect(inDatabase(h, 'refresh-token-1')).toBe(false)
    expect(await h.grantOf(row)).toBe('refresh-token-1')
    // The sync that filled the store asked Gmail with the token, not with what the row holds.
    expect(h.google.calledWith.length).toBeGreaterThan(0)
    expect(h.google.calledWith.filter((t) => t !== '').every((t) => t === 'refresh-token-1')).toBe(true)
    expect(h.inbox.mailboxStatuses()[0]).toMatchObject({ connected: true, state: 'live' })
  })

  test('renews its watch and reads a push with the token opened, and writes nothing that binds it', async () => {
    const h = await connected()
    h.google.calledWith.length = 0
    await h.mailroom.runDaily()
    expect(h.google.calledWith.length).toBeGreaterThan(0)
    expect(h.google.calledWith.filter((t) => t !== '').every((t) => t === 'refresh-token-1')).toBe(true)
    h.google.mailbox.add({ id: 'm2', threadId: 't2', from: 'Arun Mehta <arun@example.org>', subject: 'More', at: T0 + 1000 })
    await h.mailroom.receivePush('tessa@northfield.example')
    await h.drain()
    expect((h.db.query(`SELECT count(*) AS n FROM message`).get() as { n: number }).n).toBe(2)
    // The token a second connect brings (the same account, signing in again) is sealed too, in the row it replaces.
    h.google.reissue('refresh-token-1', 'refresh-token-2', 'again')
    expect((await h.connect('again')).ok).toBe(true)
    expect(stored(h).refreshToken).toMatch(SEALED)
    expect(await h.grantOf(stored(h))).toBe('refresh-token-2')
    expect(inDatabase(h, 'refresh-token-2')).toBe(false)
  })

  test('cannot be connected where the Worker holds no key, and the code is not spent', async () => {
    const h = harness({}, { credentialKey: null })
    const done = await h.connect()
    expect(done).toMatchObject({ ok: false, status: 503 })
    expect(JSON.stringify(done)).toContain('SPACE_CREDENTIAL_KEY')
    expect(h.google.exchanged).toEqual([])
    expect(h.inbox.gmailMailboxes()).toEqual([])
    // A key that is set and is not one is told as such, and is as good as none.
    const odd = harness({}, { credentialKey: 'not-a-key' })
    expect(await odd.connect()).toMatchObject({ ok: false, status: 503 })
    expect(odd.vault.problem).toContain('not 32 bytes')
    expect(odd.google.exchanged).toEqual([])
  })

  test('a sealed token moved into another account’s row does not open there, and Google is never asked with it', async () => {
    const h = await connected()
    const other = h.google.addAccount('tessa@ashgrove.example', 'refresh-ashgrove', 'code-ashgrove', WITH_CALENDAR)
    other.add({ id: 'f1', threadId: 'tf1', from: 'Arun Mehta <arun@example.org>', subject: 'Seed', at: T0 })
    expect((await h.connect('code-ashgrove')).ok).toBe(true)
    await h.drain()
    const first = stored(h)
    h.db.run(`UPDATE mailbox SET refresh_token = ?1 WHERE address = 'tessa@ashgrove.example'`, [first.refreshToken])
    h.google.accessAsked.length = 0
    const got = await h.mailroom.calendarAccess('tessa@ashgrove.example')
    expect(got).toMatchObject({ ok: false, why: 'failed' })
    expect(JSON.stringify(got)).toContain('copied from another row')
    expect(h.google.accessAsked).toEqual([])
  })
})

describe('a token kept before sealing', () => {
  /** The account as an install that connected it before this version has it: the row holds the token as it came. */
  async function legacy() {
    const h = await connected()
    h.db.run(`UPDATE mailbox SET refresh_token = 'refresh-token-1' WHERE address = 'tessa@northfield.example'`)
    expect(stored(h).refreshToken).toBe('refresh-token-1')
    return h
  }

  test('is sealed by the day’s pass, which binds only the sealed text, and the account goes on working', async () => {
    const h = await legacy()
    h.google.calledWith.length = 0
    await h.mailroom.runDaily()
    expect(stored(h).refreshToken).toMatch(SEALED)
    expect(await h.grantOf(stored(h))).toBe('refresh-token-1')
    expect(inDatabase(h, 'refresh-token-1')).toBe(false)
    expect(h.google.calledWith.filter((t) => t !== '').every((t) => t === 'refresh-token-1')).toBe(true)
    expect(h.inbox.mailboxStatuses()[0]).toMatchObject({ connected: true, state: 'live' })
    // Sealed already, so a second pass finds nothing to do.
    expect(await h.mailroom.sealStoredGrants()).toBe(0)
  })

  test('is sealed by its first use, whatever the use is, and a lapsed account’s by the pass', async () => {
    const h = await legacy()
    expect(await h.mailroom.calendarAccess('tessa@northfield.example')).toMatchObject({ ok: true })
    expect(stored(h).refreshToken).toMatch(SEALED)
    h.db.run(`UPDATE mailbox SET refresh_token = 'refresh-token-1', grant_lapsed_at = '2026-10-19T00:00:00.000Z'`)
    expect(await h.mailroom.sealStoredGrants()).toBe(1)
    expect(stored(h)).toMatchObject({ lapsedAt: '2026-10-19T00:00:00.000Z' })
    expect(stored(h).refreshToken).toMatch(SEALED)
    expect(inDatabase(h, 'refresh-token-1')).toBe(false)
  })

  test('is never written over a token that was sealed in the meantime', async () => {
    const h = await connected()
    const sealed = stored(h).refreshToken as string
    h.inbox.keepSealedGrant(stored(h).id, await h.vault.seal('someone-elses-token', 'whatever'))
    expect(stored(h).refreshToken).toBe(sealed)
  })
})

describe('with no key in the Worker', () => {
  const without = (h: H) =>
    new Mailroom({
      store: h.inbox,
      vault: createCredentialVault(undefined),
      google: h.google,
      now: () => new Date(h.now()),
      scheduleAlarm: () => {},
      topicName: 'projects/p/topics/t',
    })

  test('a token kept as it came is used as it was and left alone', async () => {
    const h = await connected()
    h.db.run(`UPDATE mailbox SET refresh_token = 'refresh-token-1'`)
    const room = without(h)
    expect(await room.calendarAccess('tessa@northfield.example')).toMatchObject({ ok: true })
    expect(await room.sealStoredGrants()).toBe(0)
    expect(stored(h).refreshToken).toBe('refresh-token-1')
  })

  test('a sealed token is refused in words, and the account can still be disconnected here (without a revoke)', async () => {
    const h = await connected()
    const room = without(h)
    const got = await room.calendarAccess('tessa@northfield.example')
    expect(got).toMatchObject({ ok: false, why: 'failed' })
    expect(JSON.stringify(got)).toContain('SPACE_CREDENTIAL_KEY')
    h.google.revoked.length = 0
    const gone = await room.disconnectMailbox(stored(h).id, OWNER_EMAIL)
    expect(gone).toEqual({ ok: true, value: { revoked: false } })
    expect(h.google.revoked).toEqual([])
    expect(stored(h).refreshToken).toBeNull()
  })

  test('a key that is another’s is told apart from a damaged value', async () => {
    const h = await connected()
    const other = createCredentialVault(btoa('x'.repeat(32)))
    await expect(other.open(stored(h).refreshToken as string, 'gmail-refresh-token|tessa@northfield.example')).rejects.toMatchObject({
      reason: 'other-key',
    })
  })
})

describe('a browser’s push keys', () => {
  async function turnOn(h: H, device: TestDevice) {
    const res = asHttp(await h.store.call('addDevice', { endpoint: device.endpoint, keys: device.keys }, null, OWNER_EMAIL))
    expect(res.status, JSON.stringify(res.json)).toBe(200)
    return res.json as { id: string }
  }
  const row = (h: H, id: string) => h.db.query(`SELECT endpoint, p256dh, auth FROM device WHERE id = ?`).get(id) as { endpoint: string; p256dh: string; auth: string }
  const testSend = async (h: H, id: string) => asHttp(await h.store.call('sendTestNotification', id, OWNER_EMAIL))

  test('are kept sealed, the address is not, and a notification the device can read is still sent', async () => {
    const h = harness()
    const device = await newDevice()
    const added = await turnOn(h, device)
    const kept = row(h, added.id)
    expect(kept.endpoint).toBe(device.endpoint)
    expect(kept.p256dh).toMatch(SEALED)
    expect(kept.auth).toMatch(SEALED)
    expect(inDatabase(h, device.keys.auth)).toBe(false)
    expect(inDatabase(h, device.keys.p256dh)).toBe(false)
    expect((await testSend(h, added.id)).status).toBe(200)
    const sent = h.pushService.to(device.endpoint)
    expect(sent).toHaveLength(1)
    expect(JSON.parse((await decrypt(device, sent[0]?.body as Uint8Array)).text)).toMatchObject({ kind: 'test' })
    // Turning notifications on again in the same browser renews the same device, sealed anew.
    const again = await turnOn(h, device)
    expect(again.id).toBe(added.id)
    expect(row(h, again.id).auth).toMatch(SEALED)
  })

  test('cannot be kept where the Worker holds no key: notifications are not turned on, in words, and nothing is written', async () => {
    const h = harness({}, { credentialKey: null })
    const device = await newDevice()
    const res = asHttp(await h.store.call('addDevice', { endpoint: device.endpoint, keys: device.keys }, null, OWNER_EMAIL))
    expect(res.status).toBe(503)
    expect(JSON.stringify(res.json)).toContain('SPACE_CREDENTIAL_KEY')
    expect(h.db.query(`SELECT count(*) AS n FROM device`).get()).toEqual({ n: 0 })
  })

  test('kept before sealing are used as they were, sealed by the notification that uses them and by the day’s pass for a device that is sent none', async () => {
    const h = harness()
    const [a, b] = [await newDevice(), await newDevice()]
    const [first, second] = [await turnOn(h, a), await turnOn(h, b)]
    for (const [d, id] of [[a, first.id], [b, second.id]] as const)
      h.db.run(`UPDATE device SET p256dh = ?2, auth = ?3 WHERE id = ?1`, [id, d.keys.p256dh, d.keys.auth])
    expect(row(h, first.id).auth).toBe(a.keys.auth)
    // A notification to the first device is readable by it, and leaves its keys sealed.
    expect((await testSend(h, first.id)).status).toBe(200)
    expect(JSON.parse((await decrypt(a, h.pushService.to(a.endpoint)[0]?.body as Uint8Array)).text)).toMatchObject({ kind: 'test' })
    expect(row(h, first.id).auth).toMatch(SEALED)
    expect(row(h, second.id).auth).toBe(b.keys.auth)
    expect(await h.notifications.sealStoredDevices()).toBe(1)
    expect(row(h, second.id).auth).toMatch(SEALED)
    expect(inDatabase(h, b.keys.auth)).toBe(false)
    expect(await h.notifications.sealStoredDevices()).toBe(0)
  })

  test('sealed for one device do not open for another’s row: the notification fails and says why', async () => {
    const h = harness()
    const [a, b] = [await newDevice(), await newDevice()]
    const [first, second] = [await turnOn(h, a), await turnOn(h, b)]
    h.db.run(`UPDATE device SET p256dh = ?2, auth = ?3 WHERE id = ?1`, [second.id, row(h, first.id).p256dh, row(h, first.id).auth])
    await testSend(h, second.id)
    expect(h.pushService.to(b.endpoint)).toEqual([])
    const listed = h.inbox.listDevices().find((d) => d.id === second.id)
    expect(listed?.lastFailure).toContain('copied from another row')
  })
})
