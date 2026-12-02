import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as wireModule from '../src/texts/wire'

/**
 * THE TEXTS BRIDGE AND THE INBOX SAY THE SAME THING. The bridge (../texts-bridge, Go, a separate AGPL program) restates the inbox's wire contract in its own language; this test runs every request the
 * bridge makes through the inbox's own bounded parser (src/texts/wire.ts), so the two cannot drift. The requests are ../texts-bridge/testdata/wire/*.json, written by the bridge's own tests from objects
 * recorded on a real phone with every word, name and number replaced by an invented one, and the bridge's tests fail if what it sends is no longer what those files say. The test reads the bridge's files
 * as data only: nothing of the bridge is imported.
 */
const bridge = join(import.meta.dir, '../../texts-bridge')
const dir = join(bridge, 'testdata/wire')
const files = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .sort()

type Parsed = { ok: true; value: unknown } | { ok: false; error: string }
type Parser = (raw: unknown) => Parsed

describe('the texts bridge restates the inbox wire contract', () => {
  test('the recorded requests exist', () => {
    expect(files.length).toBeGreaterThan(10)
    for (const call of ['push', 'work', 'outcomes', 'status', 'events'])
      expect(files.some((f) => f.startsWith(`${call}-`))).toBe(true)
  })

  const wire = Promise.resolve(wireModule as unknown as Record<string, Parser | unknown>)
  const parserFor = async (file: string): Promise<Parser> => {
    const w = await wire
    const call = file.split('-')[0]!
    const name = {
      push: 'parsePush',
      work: 'parseWorkRequest',
      outcomes: 'parseOutcomes',
      status: 'parseStatus',
      events: 'parseEvents',
    }[call]
    if (!name) throw new Error(`${file}: no call named ${call}`)
    return w[name] as Parser
  }

  for (const file of files) {
    test(`${file} is a request the inbox's own parser takes, and it drops no field the bridge sends`, async () => {
      const raw = JSON.parse(readFileSync(join(dir, file), 'utf8'))
      const parsed = (await parserFor(file))(raw)
      if (!parsed.ok) throw new Error(`${file}: the inbox's parser refused it: ${parsed.error}`)
      // what the parser kept is exactly what was sent: a field the bridge sends that the inbox does not read would show here
      expect(JSON.parse(JSON.stringify(parsed.value))).toEqual(raw)
    })
  }

  test("the push files hold every kind of chat the bridge describes, and the limits are the parser's own", async () => {
    const kinds = new Set<string>()
    for (const file of files.filter((f) => f.startsWith('push-'))) {
      for (const c of JSON.parse(readFileSync(join(dir, file), 'utf8')).chats) kinds.add(c.kind)
    }
    expect([...kinds].sort()).toEqual(['business', 'group', 'named-sender', 'person', 'short-code'])
    const w = (await wire) as {
      LIMITS: { messagesPerPush: number; chatsPerPush: number; text: number; name: number }
      TEXTS_FILL_DAYS: number
    }
    // the bounds the Go side builds its pushes under (space.go) are the parser's
    expect(w.LIMITS.messagesPerPush).toBe(500)
    expect(w.LIMITS.chatsPerPush).toBe(200)
    expect(w.LIMITS.text).toBe(20_000)
    expect(w.LIMITS.name).toBe(200)
    expect(w.TEXTS_FILL_DAYS).toBe(30)
  })

  test("the pushes carry files of the kinds the bridge tells, a marker for a chat read again, and a refused file; and the limits the Go side restates are the parser's own", async () => {
    const kinds = new Set<string>()
    let marker = false
    for (const file of files.filter((f) => f.startsWith('push-'))) {
      const push = JSON.parse(readFileSync(join(dir, file), 'utf8'))
      for (const m of push.messages) if (m.file) kinds.add(m.file.kind)
      marker = marker || (push.mediaRead?.length ?? 0) > 0
    }
    expect([...kinds].sort()).toEqual(['photo', 'voice'])
    expect(marker).toBe(true)
    const refused = JSON.parse(readFileSync(join(dir, 'outcomes-media.json'), 'utf8')).outcomes[0]
    expect(refused).toMatchObject({ kind: 'media', ok: false, reason: 'gone' })
    // the numbers space.go writes down, read out of it, against the inbox's
    const w = (await wire) as Record<string, number>
    const go = readFileSync(join(bridge, 'space.go'), 'utf8')
    const goNumber = (name: string): number => {
      const m = new RegExp(`${name}\\s*=\\s*([^/\\n]+?)\\s*//`).exec(go)
      if (!m) throw new Error(`space.go does not name ${name}`)
      const [a, b] = m[1]!.split('<<').map((x) => Number(x.trim()))
      if (b === undefined) {
        const seconds = /(\d+) \* time\.Second/.exec(m[1]!)
        return seconds ? Number(seconds[1]) * 1000 : (a as number)
      }
      return (a as number) * 2 ** (b as number)
    }
    expect(goNumber('maxCaption')).toBe(w.TEXTS_CAPTION_MAX as number)
    expect(goNumber('smallFileMax')).toBe(w.TEXTS_SMALL_FILE_MAX_BYTES as number)
    expect(goNumber('videoMax')).toBe(w.TEXTS_VIDEO_MAX_BYTES as number)
    expect(goNumber('pictureMax')).toBe(w.TEXTS_PICTURE_MAX_BYTES as number)
    expect(goNumber('pictureStepTimeout')).toBe(w.TEXTS_PICTURE_STEP_TIMEOUT_MS as number)
    expect(goNumber('maxSendText')).toBe(w.TEXTS_SEND_MAX as number)
  })

  test("the bridge says it marks reads, tells the space what the phone shows read, and reports the marks the owner's opening owed", () => {
    const heartbeat = JSON.parse(readFileSync(join(dir, 'work-heartbeat.json'), 'utf8'))
    expect(heartbeat.reads).toBe(true)
    const told = JSON.parse(readFileSync(join(dir, 'events-reads.json'), 'utf8'))
    expect(told.edits).toEqual([])
    expect(told.deletions).toEqual([])
    expect(told.reads.length).toBeGreaterThan(1)
    const done = JSON.parse(readFileSync(join(dir, 'outcomes-read.json'), 'utf8')).outcomes[0]
    expect(done).toMatchObject({ kind: 'read', ok: true })
    expect(done.upTo).toBeTruthy()
    const refused = JSON.parse(readFileSync(join(dir, 'outcomes-read-refused.json'), 'utf8')).outcomes[0]
    expect(refused).toMatchObject({ kind: 'read', ok: false, reason: 'NEWER_MESSAGE' })
  })
})
