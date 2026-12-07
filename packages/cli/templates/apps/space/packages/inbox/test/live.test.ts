// Telling the live object that mail moved: which calls tell it, that it is told only after the change is stored, and that a live object that
// is down changes nothing about the call. The real Durable Object class is driven, over a real SQLite behind the real migrations (as packages/knowledge/test/durable.test.ts drives its own).
import { Database } from 'bun:sqlite'
import { beforeAll, describe, expect, mock, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { createInstall } from '@space/workspace'
import {
  ARRIVAL_METHODS,
  ASSISTANT_METHODS,
  JMAP_METHODS,
  LEAD_METHODS,
  MAIL_METHODS,
  NOTIFY_METHODS,
  RESTORE_METHODS,
  SENT_LOG_METHODS,
  SPACE_METHODS,
  STORE_METHODS,
  TELEGRAM_MEDIA_METHODS,
  TELEGRAM_METHODS,
  TEXTS_METHODS,
} from '../src/app'
import { CHANGING_CALLS, changesMail, inboxPeople, UNFOLLOWED_CALLS } from '../src/live'
import { RESTORE_PREFIX } from '../src/restore'
import { SPACE_READ_METHODS } from '../src/space-reads'
import { deferredStart } from '../test-support/deferred-start'
import { FakeBucket } from '../test-support/fake-bucket'
import { sqlOver } from '../test-support/sql-over-sqlite'
import * as texts from '../test-support/texts'

mock.module('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}))

type Obj = { call(method: string, args: unknown[]): Promise<unknown>; alarm(): Promise<void> }
let InboxDO: new (ctx: unknown, env: unknown) => Obj

beforeAll(async () => {
  InboxDO = ((await import('../src/durable')) as unknown as { InboxDO: typeof InboxDO }).InboxDO
})

const settle = () => new Promise((r) => setTimeout(r, 0))

/** The object, in a real SQLite, whose environment binds a live object that runs `tell` for each message. `bucket` is the raw-mail bucket, where a restore's record is kept; `kv` the object's key-value storage, as a restore rolls it back. */
async function made(
  tell: (m: unknown, db: Database) => void,
  over: { bucket?: FakeBucket; kv?: Map<string, unknown> } = {},
) {
  const start = deferredStart()
  const db = new Database(':memory:')
  db.run('PRAGMA foreign_keys = ON')
  const kv = over.kv ?? new Map<string, unknown>()
  const ctx = {
    storage: {
      sql: sqlOver(db),
      transactionSync: <T>(fn: () => T): T => db.transaction(fn)(),
      getAlarm: async () => null,
      setAlarm: async () => {},
      get: async (key: string) => kv.get(key),
      put: async (key: string, value: unknown) => void kv.set(key, value),
      delete: async (key: string) => kv.delete(key),
    },
    blockConcurrencyWhile: start.blockConcurrencyWhile,
  }
  const live = {
    idFromName: (n: string) => n,
    get: () => ({ tell: (m: unknown) => tell(m, db), openPeople: () => [] }),
  }
  const object = new InboxDO(ctx, { LIVE: live, ...(over.bucket ? { RAW: over.bucket } : {}) }) as Obj
  await start.started()
  return object
}

describe('which calls tell', () => {
  test('every name the object’s `call` accepts is either one that changes what a screen draws or one that does not, so a new method is put in one on purpose', () => {
    const accepted = [
      ...STORE_METHODS,
      ...SPACE_METHODS,
      ...LEAD_METHODS,
      ...SENT_LOG_METHODS,
      ...TELEGRAM_METHODS,
      ...TEXTS_METHODS,
      ...TELEGRAM_MEDIA_METHODS,
      ...MAIL_METHODS,
      ...JMAP_METHODS,
      ...NOTIFY_METHODS,
      ...ARRIVAL_METHODS,
      ...ASSISTANT_METHODS,
      ...RESTORE_METHODS,
      ...SPACE_READ_METHODS,
    ]
    expect([...CHANGING_CALLS, ...UNFOLLOWED_CALLS].sort()).toEqual([...new Set(accepted)].sort())
    expect(CHANGING_CALLS.filter((m) => (UNFOLLOWED_CALLS as readonly string[]).includes(m))).toEqual([])
  })

  test('the changes the spec names are all there: a sync, a Cloudflare arrival, a send, a read mark, a close, a draft, a contact, a bounce and a restore', () => {
    for (const m of [
      'receivePush',
      'runDaily',
      'fileArrival',
      'sendDraft',
      'finishCompose',
      'changeConversation',
      'createDraft',
      'chat',
      'saveContactProfile',
      'keepDeliveryEvents',
      'confirmRestore',
    ]) {
      expect(changesMail(m), m).toBe(true)
    }
    for (const m of ['listConversations', 'spaceConversations', 'getConversation', 'readAttachment', 'noteCompose'])
      expect(changesMail(m), m).toBe(false)
  })

  test('mail is for the install’s people, the owner first', () => {
    const read = (file: string) => createInstall(JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8')))
    expect(inboxPeople(read('../../workspace/northfield/workspace.json'))).toEqual(['tessa@northfield.example'])
    // Another company's install has its own owner, and everyone of the install is told that mail moved: which mail each may see is the inbox's own rule (src/queue.ts `canSee`), applied to what their page reads in answer.
    expect(inboxPeople(read('../../workspace/test/fixtures/pinecrest.json'))).toEqual([
      'lane@pinecrest.test',
      'corin@pinecrest.test',
      'dana@pinecrest.test',
    ])
  })
})

describe('the object', () => {
  const MAIL_MOVED = [{ part: 'mail', people: ['tessa@northfield.example'] }]

  test('tells the owner’s pages that mail moved once a change has been stored, and a read tells nobody', async () => {
    const told: unknown[] = []
    const object = await made((m) => void told.push(m))
    await settle()
    told.length = 0
    await object.call('listDrafts', [])
    await object.call('listContacts', [])
    await settle()
    expect(told).toEqual([])
    // A push of a chat and a message: stored, so the pages read.
    await object.call('pushTexts', [texts.push([texts.person()], [texts.message({ id: 'm1' })])])
    await settle()
    expect(told).toEqual(MAIL_MOVED)
  })

  test('a call on the list that stored nothing tells nobody: a refusal, a push of Gmail with no account connected, a sync asked for with none to sync', async () => {
    const told: unknown[] = []
    const object = await made((m) => void told.push(m))
    await object.call('pushTexts', [texts.push([texts.person()], [texts.message({ id: 'm1' })])])
    await settle()
    told.length = 0
    // Refused: no such contact.
    await object.call('renameContact', ['no-such-contact', 'New Name', 'tessa@northfield.example']).catch(() => {})
    // Gmail's push for an address that has no account here, and a sync asked for when Gmail is not connected (a 409).
    await object.call('receivePush', [null])
    await object.call('requestSync', [])
    await settle()
    expect(told).toEqual([])
  })

  test('a push that holds nothing new stamps the mailbox’s last push and tells nobody (a page shows that time as it was when it was last told, and reads the new one when it is opened or anything else changes)', async () => {
    const told: unknown[] = []
    const object = await made((m) => void told.push(m))
    await object.call('pushTexts', [texts.push([texts.person()], [texts.message({ id: 'm1' })])])
    await settle()
    told.length = 0
    await object.call('pushTexts', [texts.push([texts.person()], [texts.message({ id: 'm1' })])])
    await settle()
    expect(told).toEqual([])
  })

  test('a push with a new message tells once', async () => {
    const told: unknown[] = []
    const object = await made((m) => void told.push(m))
    await object.call('pushTexts', [texts.push([texts.person()], [texts.message({ id: 'm1' })])])
    await settle()
    told.length = 0
    await object.call('pushTexts', [texts.push([texts.person()], [texts.message({ id: 'm2' })])])
    await settle()
    expect(told).toEqual(MAIL_MOVED)
  })

  test('a start of the object tells nobody: a wake, a deploy and a restart for any reason that is not a restore', async () => {
    const told: unknown[] = []
    await made((m) => void told.push(m), { bucket: new FakeBucket() })
    await made((m) => void told.push(m))
    await settle()
    expect(told).toEqual([])
  })

  /** A restore's record as src/restore.ts keeps it in the bucket. */
  const restored = (bucket: FakeBucket, at: string) =>
    void bucket.objects.set(`${RESTORE_PREFIX}${at}-restored-abc123.json`, {
      bytes: new TextEncoder().encode('{}').buffer as ArrayBuffer,
      metadata: {},
    })

  test('a start tells once after a restore took effect, and not at the starts that follow', async () => {
    const told: unknown[] = []
    const bucket = new FakeBucket()
    const kv = new Map<string, unknown>()
    restored(bucket, '2026-12-05T10:00:00.000Z')
    await made((m) => void told.push(m), { bucket, kv })
    await settle()
    expect(told).toEqual(MAIL_MOVED)
    told.length = 0
    // The next sessions find the restore already told.
    await made((m) => void told.push(m), { bucket, kv })
    await made((m) => void told.push(m), { bucket, kv })
    await settle()
    expect(told).toEqual([])
    // A second restore rolls the key-value storage back to what it held before the first was told: told again.
    kv.clear()
    restored(bucket, '2026-12-06T10:00:00.000Z')
    await made((m) => void told.push(m), { bucket, kv })
    await settle()
    expect(told).toEqual(MAIL_MOVED)
  })

  test('a bucket that will not list leaves the pages told, as before: nothing is missed for want of an answer', async () => {
    const told: unknown[] = []
    const bucket = new FakeBucket()
    bucket.failList = true
    await made((m) => void told.push(m), { bucket })
    await settle()
    expect(told).toEqual(MAIL_MOVED)
  })

  test('a live object that is down never fails or slows the call that caused the message', async () => {
    const quiet = console.warn
    console.warn = () => {}
    try {
      const object = await made(() => {
        throw new Error('the live object is down')
      })
      await settle()
      await expect(object.call('listDrafts', [])).resolves.toBeDefined()
      await object
        .call('renameContact', ['nobody', 'X', 'tessa@northfield.example'])
        .catch((e: Error) => expect(e.message).not.toContain('live object'))
      await settle()
    } finally {
      console.warn = quiet
    }
  })
})
