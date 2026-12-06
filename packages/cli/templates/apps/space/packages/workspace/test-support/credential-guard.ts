/**
 * WHAT A TRACE WOULD KEEP, HELD OUT OF EVERY TEST STATEMENT.
 *
 * With Workers tracing on, a SQL statement's span keeps the statement's text and, by Cloudflare's documentation, the values bound to it (measured on workerd, it keeps their number and not the values: docs/install.md, "What traces keep"; Cloudflare's
 * own service was not measured). A credential that is bound would be kept for seven days if it is, so the store seals a credential before it reaches a statement (packages/workspace/src/credential-vault.ts). This is the test that says it did: the fakes that hand a credential out (a Google that grants a refresh token, a calendar that
 * makes a channel's secret, a browser that subscribes) WATCH it, and every statement any of the stores' SQLite stand-ins runs is checked, through `assertWithinCloudflare` (cloudflare-limits.ts, called by the stand-ins of
 * the inbox, the calendar, Clients, Knowledge and Meet), for a bound value or a statement text that holds a watched credential. One that does fails the test that ran it, with the credential's name (never its value).
 *
 * WHAT IT CHECKS, AND WHAT IT CANNOT: the statements the tests run, with the values they bind, against the credentials the fakes handed out and tests named. A credential no fake handed out and no test watched is not seen,
 * and a stand-in it is not in (Forms' D1 one) is not checked. It is not a proof about Cloudflare: what a span keeps was measured on workerd (the text, the number of bindings, the rows read and written; no bound value and no result row) and is in docs/install.md.
 *
 * A TEST THAT MEANS TO BIND ONE (the store of rows written before sealing existed, which the test seeds in the old shape) writes them with `allowPlaintextCredentials`, around the writing only.
 */

/** Shorter than this a value is a word and not a credential: watching it would fail an innocent statement (`dev`, `1`). */
const SHORTEST = 8

const watched = new Map<string, string>()
let allowed = 0

/** A credential a fake just handed out, or a test names: from now on a statement that binds it fails. `label` is what the failure calls it. */
export function watchCredential(value: string, label: string): void {
  if (value.length >= SHORTEST) watched.set(value, label)
}

/** Stop watching everything: each test's harness starts clean, so a literal one test seeds on purpose does not fail another's. */
export function forgetCredentials(): void {
  watched.clear()
}

/** Run `fn` with the guard off: for the rows a test writes in the shape the store had before it sealed, never for a store call. */
export function allowPlaintextCredentials<T>(fn: () => T): T {
  allowed += 1
  try {
    return fn()
  } finally {
    allowed -= 1
  }
}

const text = (value: unknown): string => {
  if (typeof value === 'string') return value
  if (value instanceof Uint8Array) return new TextDecoder().decode(value)
  return ''
}

/** Throws when the statement's text or any value bound to it holds a credential being watched. */
export function assertNoCredential(query: string, bindings: readonly unknown[]): void {
  if (allowed > 0 || watched.size === 0) return
  for (const [value, label] of watched) {
    if (query.includes(value)) throw new Error(`A statement's text holds ${label}, which a trace would keep: ${query.replace(/\s+/g, ' ').slice(0, 120)}`)
    for (let i = 0; i < bindings.length; i += 1) {
      if (text(bindings[i]).includes(value))
        throw new Error(`A statement binds ${label} (as ?${i + 1}), which a trace would keep: seal it before it reaches a statement (credential-vault.ts). ${query.replace(/\s+/g, ' ').slice(0, 120)}`)
    }
  }
}
