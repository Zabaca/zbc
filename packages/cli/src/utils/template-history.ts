import { parse, parseExpression, type ParserOptions } from '@babel/parser'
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
 * it carries the answer: two fingerprints of every revision of every file the
 * templates have ever held, per unit (the engine `src`, or one module).
 *
 * A file is replaced without a flag only when nothing a person wrote is lost:
 *
 * - `exact`: its bytes, line endings aside.
 * - `shape`: what a formatter cannot change. The file is parsed, and the syntax
 *   tree and every comment, with the word it stands after, are kept. Quotes,
 *   semicolons, trailing commas, spacing and wrapping fall away; a rewritten
 *   comment or a changed string does not.
 *
 * Anything else was written or edited by the consumer.
 *
 * `scripts/template-history.ts` writes the list; it only ever grows. Shapes
 * depend on the parser's tree, so its version is pinned: one that no longer
 * matches reads a formatted file as an edit, which keeps it.
 */

export interface Prints {
  exact: string[]
  shape: string[]
}

export interface TemplateHistory {
  /** Fingerprints of every revision of every file the engine `src/` has held. */
  src: Prints
  /** The same per built-in module, keyed by directory name. */
  modules: Record<string, Prints>
}

const hash = (text: string) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 16)

const unixLines = (text: string) => text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')

export const exactPrint = (content: string): string => hash(unixLines(content))

/** Where the parser puts positions and how a token was spelled, which a formatter owns. */
const SPELLING = new Set([
  'start',
  'end',
  'loc',
  'range',
  'extra',
  'comments',
  'leadingComments',
  'trailingComments',
  'innerComments',
  'tokens',
])

export const treeText = (node: unknown): string =>
  JSON.stringify(node, (key, value) => {
    if (SPELLING.has(key)) return undefined
    return typeof value === 'bigint' ? `${value}n` : value
  })

export function parseSource(
  content: string,
  file: string,
): ReturnType<typeof parse> | ReturnType<typeof parseExpression> {
  const source = unixLines(content)
  const options: ParserOptions = { sourceType: 'module', plugins: ['typescript'], tokens: true }
  return file.endsWith('.json') ? parseExpression(source, options) : parse(source, options)
}

/** A token a formatter neither adds nor takes away, to say where a comment stands. */
const WORDS = new Set(['name', 'string', 'num', 'bigint', 'regexp', 'template'])

/**
 * Every comment, after how many words. A formatter re-indents a block comment's
 * lines, so their leading space is not counted; their text is.
 */
function comments(parsed: ReturnType<typeof parseSource>): [string, number, string][] {
  const out: [string, number, string][] = []
  let words = 0
  for (const token of (parsed as { tokens?: any[] }).tokens ?? []) {
    if (token.type === 'CommentLine' || token.type === 'CommentBlock') {
      const text = String(token.value)
        .split('\n')
        .map((line) => line.trim())
        .join('\n')
      out.push([token.type, words, text])
    } else if (token.type.keyword || WORDS.has(token.type.label)) words++
  }
  return out
}

/**
 * The fingerprint of everything in the file but its formatting, or null when
 * there is no telling: a file that is not code, or does not parse.
 */
export function shapePrint(content: string, file: string): string | null {
  if (!/\.([cm]?[jt]s|json)$/.test(file)) return null
  try {
    const parsed = parseSource(content, file)
    return hash(treeText([parsed, comments(parsed)]))
  } catch {
    return null
  }
}

/** Whether this file is a published version of ours, formatting aside. */
export function published(content: string, file: string, prints: Prints): boolean {
  if (prints.exact.includes(exactPrint(content))) return true
  const shape = shapePrint(content, file)
  return shape !== null && prints.shape.includes(shape)
}

/** The fingerprints of one file, as a set of one to compare another with. */
export function printsOf(content: string, file: string): Prints {
  const shape = shapePrint(content, file)
  return { exact: [exactPrint(content)], shape: shape === null ? [] : [shape] }
}

export function historyPath(): string {
  return path.join(templatesRoot(), 'history.json')
}

export const noPrints = (): Prints => ({ exact: [], shape: [] })

/** The shipped list. A CLI built without one knows no history, which only makes it more careful. */
export function loadTemplateHistory(file = historyPath()): TemplateHistory {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<TemplateHistory>
    return { src: parsed.src ?? noPrints(), modules: parsed.modules ?? {} }
  } catch {
    return { src: noPrints(), modules: {} }
  }
}
