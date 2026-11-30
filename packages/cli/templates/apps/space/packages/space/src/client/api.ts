// How the page talks to the Worker: a read that tells a sign-in that ended from the network, and a write that gives back what came, whatever it was.

import { BUILD_HEADER, isOtherBuild, OUT_OF_DATE_WORDS } from '../build-id'

export type Problem = 'signin' | 'network'

// ── A page that was opened before a deploy ────────────────────────────────────────────────────────────────────────────────
// The Worker names its build on every answer (src/build-id.ts). The first answer that names another build than the one this page carries says the page is OLD: the banner (`OutOfDate`, App.tsx) says so, and
// every write the page would make is refused here with nothing sent, in words, until it is reloaded. Reads go on (an old page still shows what it can), and a page that is not old never notices a thing.
let outOfDate = false
const listeners = new Set<() => void>()

/** Whether an answer has told this page it is old. */
export const isOutOfDate = (): boolean => outOfDate

/** Told when the page learns it is old (once). Returns what undoes it. */
export function onOutOfDate(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Look at an answer's build: another than this page's means the page is old. */
export function noteBuild(res: { headers: { get(name: string): string | null } }): void {
  if (outOfDate || !isOtherBuild(res.headers.get(BUILD_HEADER))) return
  outOfDate = true
  for (const l of [...listeners]) l()
}

/** What a write answers when the page is old: a refusal the page already knows how to say (nothing was sent), so the words reach the person and the message stays in the box. */
const OLD_PAGE_ANSWER = { status: 409, type: 'basic', body: { error: `${OUT_OF_DATE_WORDS} Nothing was sent.` } } as const

/** For a test: the page is new again. */
export function forgetOutOfDate(): void {
  outOfDate = false
}

export type Fetched<T> = { ok: true; value: T } | { ok: false; problem: Problem; status?: number; message?: string }

/**
 * A read of the Worker. A sign-in that ended arrives as a 401 or as Access's redirect (opaque, with `redirect: 'manual'`), and is told apart from
 * the network. A refusal the Worker made in words (`{ error }`) is carried, so the page can say it.
 */
export async function read<T>(url: string, signal?: AbortSignal): Promise<Fetched<T>> {
  try {
    const res = await fetch(url, { headers: { accept: 'application/json' }, redirect: 'manual', cache: 'no-store', ...(signal && { signal }) })
    noteBuild(res)
    if (res.type === 'opaqueredirect' || res.status === 401) return { ok: false, problem: 'signin' }
    if (!res.ok) {
      let message: string | undefined
      try {
        const body = (await res.json()) as { error?: unknown }
        if (typeof body.error === 'string') message = body.error
      } catch {
        // not JSON: the status is all there is
      }
      return { ok: false, problem: 'network', status: res.status, ...(message !== undefined && { message }) }
    }
    return { ok: true, value: (await res.json()) as T }
  } catch {
    return { ok: false, problem: 'network' }
  }
}

/**
 * A write. What came back is returned as it is, for compose.ts to classify (`outcomeOf`): a write the page cannot tell the end of must not be
 * made to look like a failure that can be tried again. Never follows a redirect (Access's sign-in is one), never reads the cache.
 */
export async function writeForm(url: string, body: unknown, files: readonly File[]): Promise<{ status: number; type: string; body: unknown } | 'network'> {
  if (outOfDate) return OLD_PAGE_ANSWER
  const form = new FormData()
  form.set('json', JSON.stringify(body))
  for (const f of files) form.append('file', f, f.name)
  try {
    const res = await fetch(url, { method: 'POST', headers: { accept: 'application/json', 'x-space-write': '1' }, body: form, redirect: 'manual', cache: 'no-store' })
    noteBuild(res)
    let parsed: unknown = null
    try {
      parsed = await res.json()
    } catch {
      // an answer that is not JSON is read by the caller as what it is: not an outcome
    }
    return { status: res.status, type: res.type, body: parsed }
  } catch {
    return 'network'
  }
}

export async function write(url: string, body: unknown): Promise<{ status: number; type: string; body: unknown } | 'network'> {
  if (outOfDate) return OLD_PAGE_ANSWER
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body), redirect: 'manual', cache: 'no-store' })
    noteBuild(res)
    let parsed: unknown = null
    try {
      parsed = await res.json()
    } catch {
      // an answer that is not JSON is read by the caller as what it is: not an outcome
    }
    return { status: res.status, type: res.type, body: parsed }
  } catch {
    return 'network'
  }
}
