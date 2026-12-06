/**
 * WHAT CLOUDFLARE'S SQLITE REFUSES THAT THE TEST SQLITE TAKES.
 *
 * The tests run over bun's SQLite, which allows a compound statement (UNION, INTERSECT, EXCEPT) 500 terms; a Durable Object's SQLite allows 5, and fails a longer one with "too many terms in compound SELECT". Bun cannot
 * lower the limit, so the harness counts instead: every statement the store runs through `sqlOver` is checked here before it runs, and one that Cloudflare would refuse fails the test that ran it. 0.4.19 shipped a look that joined
 * eleven SELECTs with UNION ALL, every test passed, and every bridge's work request answered 500 on Cloudflare until it was put back.
 *
 * The figures: the compound terms and the LIKE pattern were measured on workerd (miniflare's real Durable Object SQLite: five UNION ALL terms run and six fail; a pattern of 50 bytes runs and 51 fails, the percent signs and escapes counted); the bound parameters and the length are Cloudflare's published limits for SQL storage.
 *
 * WHAT IT CHECKS, AND WHAT IT CANNOT: the statements the tests run, with the values they bind. A statement built only on a path no test takes is not seen, and a LIKE whose pattern is put together in the SQL (`'%' || ?1 || '%'`) is judged by its bound word, not its pattern. Every other limit of Cloudflare's SQLite (expression depth, columns in a result) is not counted.
 */
import { assertNoCredential } from './credential-guard'

export const COMPOUND_TERMS = 5
export const BOUND_PARAMETERS = 100
export const STATEMENT_BYTES = 100_000
export const LIKE_PATTERN_BYTES = 50

/** The statement with its comments and its quoted text and names taken out, so that what is left is the words and brackets of the SQL itself. */
function bare(query: string): string {
  let out = ''
  let quote: string | null = null
  let comment: 'line' | 'block' | null = null
  for (let i = 0; i < query.length; i += 1) {
    const char = query[i] as string
    const next = query[i + 1]
    if (comment === 'line') {
      if (char === '\n') comment = null
      continue
    }
    if (comment === 'block') {
      if (char === '*' && next === '/') {
        comment = null
        i += 1
      }
      continue
    }
    if (quote !== null) {
      if (char === quote) quote = null
      continue
    }
    if (char === '-' && next === '-') {
      comment = 'line'
      i += 1
      continue
    }
    if (char === '/' && next === '*') {
      comment = 'block'
      i += 1
      continue
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char
      out += ' '
      continue
    }
    out += char
  }
  return out
}

/**
 * The most SELECTs any one compound in the statement joins: each parenthesis is a statement of its own (a subquery's chain is counted apart from the chain around it, as SQLite counts it), a semicolon starts a new one (a
 * trigger's body is several), and a chain of n operators is n + 1 terms. A statement with no compound is 1.
 */
export function compoundTerms(query: string): number {
  const stack: number[] = [0]
  let most = 1
  const close = (): void => {
    most = Math.max(most, (stack.pop() ?? 0) + 1)
  }
  const text = bare(query)
  const word = /\b(UNION|INTERSECT|EXCEPT)\b|[();]/gi
  for (let found = word.exec(text); found !== null; found = word.exec(text)) {
    const token = found[0]
    if (token === '(') stack.push(0)
    else if (token === ')') {
      close()
      if (stack.length === 0) stack.push(0)
    } else if (token === ';') {
      close()
      stack.push(0)
    } else stack[stack.length - 1] = (stack[stack.length - 1] ?? 0) + 1
  }
  while (stack.length > 0) close()
  return most
}

/** The bytes of each LIKE or GLOB pattern the statement carries: a literal in its text, or the value bound at the placeholder it names (`?3`, or a plain `?` by its place among the placeholders, as SQLite numbers them). */
function patternBytes(query: string, bindings: readonly unknown[]): number[] {
  const bytes = (value: string): number => new TextEncoder().encode(value).length
  const out: number[] = []
  for (const found of query.matchAll(/\b(?:LIKE|GLOB)\s+'((?:[^']|'')*)'/gi)) out.push(bytes((found[1] as string).replace(/''/g, "'")))
  const text = bare(query)
  // The placeholders in order of appearance, each with its number: `?N` is N, and a plain `?` is one past the largest so far.
  const numbered = new Map<number, number>()
  let largest = 0
  for (const mark of text.matchAll(/\?(\d*)/g)) {
    const n = mark[1] === '' ? largest + 1 : Number(mark[1])
    largest = Math.max(largest, n)
    numbered.set(mark.index as number, n)
  }
  for (const found of text.matchAll(/\b(?:LIKE|GLOB)\s+(\?\d*)/gi)) {
    const at = (found.index as number) + found[0].length - (found[1] as string).length
    const n = numbered.get(at)
    const value = n === undefined ? undefined : bindings[n - 1]
    if (typeof value === 'string') out.push(bytes(value))
  }
  return out
}

/** Throws when Cloudflare's SQLite would refuse this statement for a limit the test SQLite does not have. */
export function assertWithinCloudflare(query: string, bindings: readonly unknown[]): void {
  const terms = compoundTerms(query)
  if (terms > COMPOUND_TERMS)
    throw new Error(
      `A statement of ${terms} compound terms: Cloudflare's SQLite allows ${COMPOUND_TERMS} ("too many terms in compound SELECT"), and bun's allows hundreds. ${query.replace(/\s+/g, ' ').slice(0, 200)}`,
    )
  if (bindings.length > BOUND_PARAMETERS)
    throw new Error(
      `A statement with ${bindings.length} bound parameters: Cloudflare's SQLite allows ${BOUND_PARAMETERS}.`,
    )
  if (query.length > STATEMENT_BYTES)
    throw new Error(`A statement of ${query.length} characters: Cloudflare's SQLite allows ${STATEMENT_BYTES} bytes.`)
  for (const size of patternBytes(query, bindings))
    if (size > LIKE_PATTERN_BYTES)
      throw new Error(
        `A LIKE pattern of ${size} bytes: Cloudflare's SQLite allows ${LIKE_PATTERN_BYTES} ("LIKE or GLOB pattern too complex"), and bun's allows far more. ${query.replace(/\s+/g, ' ').slice(0, 200)}`,
      )
  // And the third thing a stand-in guards: that no credential a fake handed out is in the statement or bound to it (credential-guard.ts), which a trace of the real object would keep.
  assertNoCredential(query, bindings)
}
