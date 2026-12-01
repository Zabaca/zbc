/**
 * The bridge's one adapter over the space: its seven calls (../inbox/src/telegram/wire.ts has the contract; the inbox's door serves these and nothing else). Five are a POST of one JSON object; the sixth, `media`
 *, is a POST of one photo's or voice note's bytes; the seventh, `picture`, is a POST whose answer is the bytes of the picture of a send the space is offering.
 * The loop and the sync are tested against a fake of `SpacePort`, and the real client below against a fake `fetch`.
 *
 * ── THE DOOR ─────────────────────────────────────────────────────────────
 * Every call carries the bridge's service token in Access's two headers (`CF-Access-Client-Id` and `-Secret`), on the bridge's own path of the space
 * (`.../agent/telegram`); Access admits the token and no one else there. The token is read from the bridge's environment, which only the bridge's process should be able to read, and
 * is never logged: an error names the status and the call, never a header or a body.
 *
 * ── WHAT A FAILURE MEANS ─────────────────────────────────────────────────
 * `Retryable`: the space did not take it and may later (no answer, a 5xx, a 429, a 408, and a 401 or 403, which is a token or an Access problem that a fix on the other side
 * clears). The sync keeps the batch in memory and tries again with a backoff, and Telegram's position does not move until the space has stored the batch. `Permanent`: the
 * space understood and refused it (a 400, 404, 409 or 422): the bridge's bug, or the wrong account; retrying the same bytes would never help, so the process exits and the
 * supervisor restarts it (the reason is in the journal).
 */
import type {
  EventsResult,
  MediaResult,
  OutcomesResult,
  PushResult,
  TelegramEvents,
  TelegramOutcome,
  TelegramPush,
  TelegramState,
  TelegramWork,
} from '../../inbox/src/telegram/wire'
import { SEND_FETCH_TIMEOUT_MS, TELEGRAM_VIDEO_MAX_BYTES } from '../../inbox/src/telegram/wire'

export interface SpacePort {
  push(body: TelegramPush): Promise<PushResult>
  events(body: TelegramEvents): Promise<EventsResult>
  /** The work request and the heartbeat. `newest` also asks for the newest stored message id of every chat. */
  work(account: string, newest?: boolean): Promise<TelegramWork>
  /** What became of the work the space owed (read marks), so it stops being offered. */
  outcomes(account: string, outcomes: TelegramOutcome[]): Promise<OutcomesResult>
  status(account: string, state: TelegramState, reason?: string): Promise<void>
  /** One photo or voice note the space asked for: the file is the body. The space keeps it only for a message it is waiting on; a refusal (409: nothing is owed for it any more) is `Permanent`. */
  media(account: string, chatId: string, id: number, bytes: Uint8Array): Promise<MediaResult>
  /**
   * The picture of a send the space is offering, by the send's id and the random id it was offered under: the one call that gives a file OUT of the space. `refused` (a 404 or 409) means the send is no longer
   * offered, so nothing is sent and nothing is reported; a space that does not answer is `Retryable`, as everywhere.
   */
  picture(account: string, messageId: string, randomId: string): Promise<{ ok: true; bytes: Uint8Array } | { ok: false }>
}

export class Retryable extends Error {
  constructor(
    readonly call: string,
    detail: string,
  ) {
    super(`the space did not take ${call}: ${detail}`)
  }
}

export class Permanent extends Error {
  constructor(
    readonly call: string,
    readonly status: number,
    detail: string,
  ) {
    super(`the space refused ${call} (${status}): ${detail}`)
  }
}

export interface SpaceClientOptions {
  /** The bridge's door: "https://space.northfield.example/agent/telegram". */
  base: string
  clientId: string
  clientSecret: string
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  /** How long one call may take before it counts as unanswered. */
  timeoutMs?: number
}

const RETRY_STATUSES = new Set([401, 403, 408, 429])

/** The space's error text, one short line: the inbox's refusals are sentences without secrets, but a proxy's page is not, so the first line is cut. */
const briefly = (s: string): string => s.replace(/\s+/g, ' ').trim().slice(0, 160)

export function spaceClient(o: SpaceClientOptions): SpacePort {
  const doFetch = o.fetch ?? ((url, init) => fetch(url, init))
  const base = o.base.replace(/\/+$/, '')
  async function call<T>(name: string, path: string, body: unknown, file?: Uint8Array): Promise<T> {
    let res: Response
    try {
      res = await doFetch(`${base}${path}`, {
        method: 'POST',
        headers: {
          'content-type': file ? 'application/octet-stream' : 'application/json',
          'cf-access-client-id': o.clientId,
          'cf-access-client-secret': o.clientSecret,
        },
        body: file ? (file as unknown as RequestInit['body']) : JSON.stringify(body),
        // A file is up to 50 MB (a video) over a home line: five minutes, against 30 seconds for a call of words. The body carries its length (a Uint8Array does), which the door needs to stream it.
        signal: AbortSignal.timeout(file ? Math.max(o.timeoutMs ?? 30_000, 300_000) : (o.timeoutMs ?? 30_000)),
      })
    } catch (e) {
      throw new Retryable(name, (e as Error).name === 'TimeoutError' ? 'no answer in time' : 'could not reach it')
    }
    if (res.ok) {
      try {
        return (await res.json()) as T
      } catch {
        throw new Retryable(name, 'the answer was not JSON')
      }
    }
    const detail = briefly(await res.text().catch(() => ''))
    if (res.status >= 500 || RETRY_STATUSES.has(res.status)) throw new Retryable(name, `${res.status} ${detail}`)
    throw new Permanent(name, res.status, detail)
  }
  /** The seventh call: a POST whose answer is a file's bytes. */
  async function fetchPicture(account: string, messageId: string, randomId: string) {
    const name = 'picture'
    let res: Response
    try {
      res = await doFetch(`${base}/api/picture?${new URLSearchParams({ account, message: messageId, random: randomId })}`, {
        method: 'POST',
        headers: { 'cf-access-client-id': o.clientId, 'cf-access-client-secret': o.clientSecret },
        signal: AbortSignal.timeout(Math.max(o.timeoutMs ?? 30_000, SEND_FETCH_TIMEOUT_MS)),
      })
    } catch (e) {
      throw new Retryable(name, (e as Error).name === 'TimeoutError' ? 'no answer in time' : 'could not reach it')
    }
    if (res.ok) {
      try {
        return { ok: true as const, bytes: new Uint8Array(await res.arrayBuffer()) }
      } catch {
        throw new Retryable(name, 'the picture did not arrive whole')
      }
    }
    const detail = briefly(await res.text().catch(() => ''))
    // The space is no longer offering that send (settled, taken back, past its window, or not the one it was told): nothing is sent, and it is not an error.
    if (res.status === 404 || res.status === 409) return { ok: false as const }
    if (res.status >= 500 || RETRY_STATUSES.has(res.status)) throw new Retryable(name, `${res.status} ${detail}`)
    throw new Permanent(name, res.status, detail)
  }
  return {
    push: (body) => call('push', '/api/push', body),
    events: (body) => call('events', '/api/events', body),
    picture: fetchPicture,
    // `media: true` says this bridge takes files: the space offers them only to one that does. `videoMax` says it takes videos up to 50 MB: the space offers a video over 10 MB only to one that says so.
    // `pictures: true` says it sends pictures: the space offers a send that carries one only to such a bridge, since an older one would send the caption alone.
    work: (account, newest) => call('work', '/api/work', { account: { id: account }, media: true, videoMax: TELEGRAM_VIDEO_MAX_BYTES, pictures: true, ...(newest && { newest: true }) }),
    outcomes: (account, outcomes) => call('outcomes', '/api/outcomes', { account: { id: account }, outcomes }),
    media: (account, chatId, id, bytes) =>
      call('media', `/api/media?${new URLSearchParams({ account, chat: chatId, id: String(id) })}`, undefined, bytes),
    status: async (account, state, reason) => {
      await call('status', '/api/status', { account: { id: account }, state, ...(reason && { reason }) })
    },
  }
}
