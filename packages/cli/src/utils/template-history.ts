import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { templatesRoot } from './copy-template'

/**
 * What `zbc update` needs to tell our own old code from a consumer's.
 *
 * A copy-mode project holds the engine and the built-in modules as plain files,
 * and a module directory named `d1` says nothing about who wrote what is in it:
 * one consumer's `d1` is a copy of ours from an earlier release, another's was
 * written before ours existed. The published CLI has no git history to ask, so
 * it carries the answer: a fingerprint of every revision of every file the
 * templates have ever held, per unit (the engine `src`, or one module). A file
 * whose fingerprint is in the set is ours, at some vintage, and is safe to
 * replace or prune. One that is not was written or edited by the consumer.
 *
 * `scripts/template-history.ts` writes the list; it only ever grows.
 */

export interface TemplateHistory {
  /** Fingerprints of every revision of every file the engine `src/` has held. */
  src: string[]
  /** The same per built-in module, keyed by directory name. */
  modules: Record<string, string[]>
}

/**
 * Reduce a file to what it does. Out go the things a formatter owns (quote
 * style, semicolons, trailing commas, every space and line break, so a long
 * import prettier wrapped over six lines still reads as ours) and comments.
 *
 * Comments go because the question here is whether replacing the file loses
 * the consumer anything that runs: one consumer rewrote the punctuation of
 * every comment in its copy of the engine, and without this no update could
 * ever reach it. A `//` straight after a colon is left alone, since that is a
 * URL in a string far more often than a comment.
 */
export function normalize(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/["`]/g, "'")
    .replace(/\s+/g, '')
    .replace(/;/g, '')
    .replace(/,(?=[)\]}])/g, '')
}

/** Sixteen hex characters of the normalised content's sha256. */
export function fingerprint(content: string): string {
  return crypto.createHash('sha256').update(normalize(content)).digest('hex').slice(0, 16)
}

export function historyPath(): string {
  return path.join(templatesRoot(), 'history.json')
}

/** The shipped list. A CLI built without one knows no history, which only makes it more careful. */
export function loadTemplateHistory(file = historyPath()): TemplateHistory {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<TemplateHistory>
    return { src: parsed.src ?? [], modules: parsed.modules ?? {} }
  } catch {
    return { src: [], modules: {} }
  }
}
