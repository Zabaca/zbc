/**
 * The bridge's three unknowns (catch-up, the send key, online status), answered against the real
 * Telegram after the owner has signed in. Run where the bridge runs, with the bridge's environment,
 * and with the bridge STOPPED first (a login used by two programs at once can be ended by Telegram):
 *
 *   bun src/probe.ts <command> [args]
 *
 * then start the bridge again.
 *
 * Commands (each prints what it found, in counts and kinds, never message text):
 *
 *   mark                  Save Telegram's position now (updates.getState) to the state file.
 *   catch-up              Ask Telegram for the account's difference since the saved position, after
 *                         the bridge was stopped for a while: proves the difference returns what
 *                         happened (the kinds of update it carries: new messages, edits, deletions,
 *                         read marks) and whether the gap is "too long". Then, for each channel or
 *                         supergroup the answer mentioned, asks its own difference too (the
 *                         account's position does not cover them). Run `mark`, stop for an hour
 *                         with a few messages arriving, then run this.
 *   online [--seconds N]  Stay connected N seconds (default 120) as the bridge is, reporting
 *                         offline, so the owner can look at their status from a second account.
 *   send-key --yes        Send one short test text to the owner's own Saved Messages twice with the
 *                         SAME random id, and say whether Telegram stored one message or two.
 *                         This is a send as the owner: run it only after they say so.
 *   send-picture --yes [--file PATH | --size WxH] [--caption TEXT | --caption-length N] [--repeat]
 *                         Send one picture to Saved Messages as a photo: a PNG the probe draws (default 800x600; a very
 *                         tall one tries Telegram's dimension limit) or a file where the probe runs (a JPEG), with or without words (a caption
 *                         at the limit, 1024, and one past it, 1025), and with --repeat the same picture again under the SAME random
 *                         id, saying whether Telegram stored one message or two. Prints sizes, ids and Telegram's answer codes, never the words.
 *                         A send as the owner: run it only after they say so.
 *
 * The probe keeps its position in $PROBE_STATE (default /var/lib/telegram-bridge/probe.json): two numbers and a date, no message. Where that is a temporary place (a pod's /tmp), `mark` followed by `catch-up` in another run finds no position, so run both in one place; the commands that send or stay connected need none.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'
import { runBridge, realClock } from './bridge'
import { readConfig } from './config'
import { gramjsPort } from './gramjs'
import type { Position } from './port'

const STATE = process.env.PROBE_STATE ?? '/var/lib/telegram-bridge/probe.json'
const [command, ...rest] = process.argv.slice(2)
const config = readConfig(process.env)
const tg = gramjsPort({ apiId: config.apiId, apiHash: config.apiHash, session: config.session })

async function connected() {
  await tg.connect()
  await tg.state() // throws LoginEndedError (with Telegram's reason) when the login is no longer valid
  await tg.me()
}

async function main() {
  if (command === 'mark') {
    await connected()
    const pos = await tg.state()
    writeFileSync(STATE, JSON.stringify({ at: new Date().toISOString(), pos }))
    console.log(`position saved (pts ${pos.pts}, date ${new Date(pos.date * 1000).toISOString()})`)
  } else if (command === 'catch-up') {
    if (!existsSync(STATE)) throw new Error('no saved position: run `mark` first')
    const saved = JSON.parse(readFileSync(STATE, 'utf8')) as { at: string; pos: Position }
    await connected()
    let pos = saved.pos
    for (let step = 1; step <= 20; step++) {
      const d = await tg.difference(pos)
      const kinds = Object.entries(d.kinds).map(([k, n]) => `${k}=${n}`).join(' ') || 'none'
      console.log(`step ${step}: ${d.kind}; new messages ${d.newMessages}; other updates ${d.otherUpdates}; kinds: ${kinds}`)
      for (const ch of d.channels) {
        const cd = await tg.channelDifference(ch)
        console.log(`  channel ${ch.id} (own position ${ch.pts ?? 'none given'}): ${cd.kind}; new messages ${cd.newMessages}; other updates ${cd.otherUpdates}`)
      }
      if (d.kind === 'empty' || d.kind === 'too-long' || d.kind === 'difference' || !d.next) break
      pos = d.next
    }
    console.log(`asked from the position saved at ${saved.at}`)
  } else if (command === 'online') {
    const i = rest.indexOf('--seconds')
    const seconds = i >= 0 ? Number(rest[i + 1]) : 120
    if (!Number.isFinite(seconds) || seconds < 10) throw new Error('--seconds must be at least 10')
    const stop = new AbortController()
    setTimeout(() => stop.abort(), seconds * 1000)
    console.log(`connected as the bridge is for ${seconds}s; look at the owner's last-seen from a second account now`)
    const outcome = await runBridge({ tg, clock: realClock, log: (l) => console.log(l), pingMs: 30_000, requestTimeoutMs: 30_000, silenceMs: 300_000, offlineEveryMs: 300_000, signal: stop.signal })
    console.log(`finished: ${outcome.kind}`)
  } else if (command === 'send-key') {
    if (!rest.includes('--yes')) {
      console.log('This sends a short test text to the owner\'s own Saved Messages, twice, with one random id. Add --yes once the owner has said to.')
      return
    }
    await connected()
    const randomId = (BigInt.asUintN(62, BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000)))).toString()
    const text = `bridge probe ${new Date().toISOString()} (safe to delete)`
    const first = await tg.sendToSavedMessages(text, randomId)
    let second: { messageId: number } | string
    try {
      second = await tg.sendToSavedMessages(text, randomId)
    } catch (e) {
      second = `refused: ${(e as Error).message}`
    }
    console.log(`first send: message id ${first.messageId}`)
    console.log(`repeat with the same id: ${typeof second === 'string' ? second : `message id ${second.messageId}${second.messageId === first.messageId ? ' (the same message: Telegram stored one)' : ' (a different id: check Saved Messages for two copies)'}`}`)
  } else if (command === 'send-picture') {
    await sendPicture()
  } else {
    console.log('usage: probe.js mark | catch-up | online [--seconds N] | send-key --yes | send-picture --yes [--file PATH | --size WxH] [--caption TEXT | --caption-length N] [--repeat]')
    process.exitCode = 2
  }
}

const flag = (name: string): string | undefined => {
  const i = rest.indexOf(name)
  return i >= 0 ? rest[i + 1] : undefined
}

/**
 * The picture probe: send ONE picture to the owner's own Saved Messages as a photo, so the unknowns that need the real Telegram are answered without writing to anyone else. Run with the service stopped (one login, one
 * place), only after the owner has said to. The picture is a PNG the probe draws itself (`--size WxH`, default 800x600; a very tall one is the test of Telegram's dimension limit) or a file the owner put where the probe runs
 * (`--file PATH`, which is how a JPEG is tried); the words are `--caption TEXT` or that many characters (`--caption-length N`: 1024 is the limit this build assumes, 1025 the one past it). `--repeat` sends the same
 * picture again under the SAME random id and says whether Telegram stored one message or two. It prints sizes, the message ids and Telegram's answer codes: never the caption.
 */
async function sendPicture(): Promise<void> {
  if (!rest.includes('--yes')) {
    console.log("This sends a picture to the owner's own Saved Messages as a photo. Add --yes once the owner has said to.")
    return
  }
  const file = flag('--file')
  const size = (flag('--size') ?? '800x600').match(/^(\d{1,5})x(\d{1,5})$/)
  if (!file && !size) throw new Error('--size is WIDTHxHEIGHT, like 800x600')
  const bytes = file ? new Uint8Array(readFileSync(file)) : solidPng(Number(size?.[1]), Number(size?.[2]))
  const length = flag('--caption-length')
  const caption = flag('--caption') ?? (length ? 'x'.repeat(Number(length)) : '')
  await connected()
  const randomId = BigInt.asUintN(62, BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000))).toString()
  console.log(`picture: ${bytes.length} bytes; caption: ${caption.length} characters`)
  const once = async (): Promise<number | string> => {
    try {
      return (await tg.sendPictureToSavedMessages(bytes, caption, randomId)).messageId
    } catch (e) {
      const m = (e as { errorMessage?: string }).errorMessage
      return `refused: ${m ?? (e as Error).message}`
    }
  }
  const first = await once()
  console.log(`first send: ${typeof first === 'string' ? first : `message id ${first}`}`)
  if (rest.includes('--repeat') && typeof first === 'number') {
    const second = await once()
    console.log(`repeat with the same id: ${typeof second === 'string' ? second : `message id ${second}${second === first ? ' (the same message: Telegram stored one)' : ' (a different id: check Saved Messages for two copies)'}`}`)
  }
}

/** A grayscale PNG of the given size, drawn here (a diagonal ramp, so it is a picture and not one flat colour): deflate from node:zlib and the chunks' CRCs by hand. */
function solidPng(width: number, height: number): Uint8Array {
  const crcTable = new Uint32Array(256).map((_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (b: Uint8Array): number => {
    let c = 0xffffffff
    for (const byte of b) c = (crcTable[(c ^ byte) & 0xff] as number) ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length)
    const view = new DataView(out.buffer)
    view.setUint32(0, data.length)
    out.set(new TextEncoder().encode(type), 4)
    out.set(data, 8)
    view.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)))
    return out
  }
  const header = new Uint8Array(13)
  const hv = new DataView(header.buffer)
  hv.setUint32(0, width)
  hv.setUint32(4, height)
  header[8] = 8 // bit depth
  header[9] = 0 // grayscale
  const raw = new Uint8Array((width + 1) * height)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) raw[y * (width + 1) + 1 + x] = (x + y) & 0xff
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', new Uint8Array(deflateSync(raw))), chunk('IEND', new Uint8Array(0))]
  const png = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    png.set(p, at)
    at += p.length
  }
  return png
}

try {
  await main()
} catch (e) {
  console.error(`probe failed: ${(e as Error).message}`)
  process.exitCode = 1
} finally {
  await tg.disconnect()
}
process.exit(process.exitCode ?? 0)
