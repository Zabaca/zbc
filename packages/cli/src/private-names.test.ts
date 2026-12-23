import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

/**
 * This repository is public and its modules grew out of private projects: no
 * tracked file names one, its people or its hosts. Say what the sentence needs
 * instead ("one consumer's own module"), and invent the names in
 * a test.
 *
 * The names are not listed here, only the first 16 hex characters of each one's
 * sha256. To add one, write it in lower case with nothing between its words
 * ("Some Project" is `someproject`):
 *
 *   printf %s someproject | shasum -a 256 | cut -c1-16
 *
 * What this cannot do:
 * - hide a name from someone who guesses it: they can hash the guess;
 * - know a name nobody has added;
 * - see a name inside a longer word (`someprojects`), or one of more than three
 *   words, or one broken over two lines;
 * - read base64: a long unbroken run with capitals, small letters and digits
 *   spells short names by chance, so it is skipped;
 * - guard the font lists under `.claude/skills/ui-ux-pro-max/data`, someone
 *   else's data full of names that are words.
 */
const PRIVATE = `
  01484d723634157f 037c07b23a199016 0765b48639052909 0f6360072cf8ed9f 119c9ae6f9ca741b
  123d82871543240e 2bf63c7a156e0e84 2ca3b666d1bc851a 31d123108dba5fd3 35d55c9b4d2477b3
  3b6eacba866af413 3e925d8547e1171c 403d2d442d47b002 47fceb86fa0afc25 567bca67a9db5908
  5eca53c0117f1e84 66d6790a07c314bb 6dab2a4458e56d7a 6e710cdc738882d3 7256aa46d2ba6e6a
  74187746c565441f 7d9a4bdcf82d365f 8a4e27f17242552a 8c4fdf0ede48cb13 95d1932ebab1e5f3
  96834dfac8fcec9a 988bd3e8acf41cc8 9a6de47c70541d08 9baf49839728805d 9d7ab7eb4fa42d59
  a36845840e05669c a49aea3ed7d6f13c b84dd41affb8c9d6 bfaa65a1b7a6da9b d942991b53e6c046
  de940cd708cd7789 dfb316701857783d e4a8fecfef7aba47 e6be0588fd484bfa ec020cb57510f509
  ee6de848d5dfd827 fb2491a71b28ce86 13bbbbfaaf34c58e 45989895066fdbdc
`

/** Names a file has to hold, by the same hash. */
const ALLOWED: Record<string, string[]> = {
  // The space's own check for a private package scope, changed where the space is.
  'packages/cli/templates/apps/space/packages/workspace/src/public-check.ts': ['31d123108dba5fd3'],
  'packages/cli/templates/apps/space/packages/workspace/test/public-check.test.ts': [
    '31d123108dba5fd3',
  ],
  // Live DNS records and a live hostname: renaming one is a change to what runs.
  'packages/infra/environments/production/zabaca-zone.ts': ['0765b48639052909', '3b6eacba866af413'],
  'packages/landing/wrangler.jsonc': ['119c9ae6f9ca741b'],
  // Microsoft's product of the same name.
  'docs/research/claude-code-wire.html': ['dfb316701857783d'],
}

const ROOT = path.join(import.meta.dir, '../../..')

const SKIPPED = '.claude/skills/ui-ux-pro-max/data/'

const hashes = new Map<string, string>()

function hash(word: string): string {
  let found = hashes.get(word)
  if (found === undefined) {
    found = createHash('sha256').update(word).digest('hex').slice(0, 16)
    hashes.set(word, found)
  }
  return found
}

const OPAQUE = /[A-Za-z0-9+/=]{40,}/g

const isOpaque = (run: string) => /[A-Z]/.test(run) && /[a-z]/.test(run) && /[0-9]/.test(run)

/**
 * Where `text` holds one of `names`: every word, and every two or three in a
 * row run together, `camelCase` counting as two words.
 */
function findNames(text: string, names: Set<string>): { line: number; name: string }[] {
  const found: { line: number; name: string }[] = []
  text.split('\n').forEach((raw, index) => {
    const line = raw.replace(OPAQUE, (run) => (isOpaque(run) ? ' ' : run))
    const words: string[] =
      line
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .match(/[a-z0-9]+/g) ?? []
    // As written too, so a name with a capital inside it is one word as well.
    words.push(...(line.toLowerCase().match(/[a-z0-9]+/g) ?? []))
    const runs = words.flatMap((word, i) => [
      word,
      word + (words[i + 1] ?? ''),
      word + (words[i + 1] ?? '') + (words[i + 2] ?? ''),
    ])
    for (const name of new Set(runs)) {
      if (names.has(hash(name))) found.push({ line: index + 1, name })
    }
  })
  return found
}

describe('no private name is published', () => {
  test('a listed name is found however it is written, and not inside a longer word', () => {
    const names = new Set([hash('zephyrwidget')])
    for (const written of [
      'zephyrwidget',
      "Zephyr Widget's own module",
      'zephyr-widget',
      'ZephyrWidget',
      'ZEPHYR_WIDGET_TOKEN',
      'https://zephyr.widget/x',
      'const zephyrWidgetRoot = 1',
    ]) {
      expect(findNames(written, names).length).toBeGreaterThan(0)
    }
    expect(findNames('zephyrwidgets, a zephyr and a widget', names)).toEqual([])
    expect(findNames('wZephyrWidget/' + 'aB3'.repeat(20), names)).toEqual([])
    expect(findNames('/home/someone/projects/zephyrwidget/packages/infra', names)).not.toEqual([])
  })

  test('no tracked file holds one, in its text or its path', () => {
    const names = new Set(PRIVATE.split(/\s+/).filter(Boolean))
    const listed = spawnSync('git', ['ls-files', '-z'], {
      cwd: ROOT,
      maxBuffer: 64 * 1024 * 1024,
    })
    const files = listed.stdout
      .toString()
      .split('\0')
      .filter((file) => file && !file.startsWith(SKIPPED))
    // A list or a tree with nothing in it would pass by matching nothing.
    expect(names.size).toBeGreaterThan(30)
    expect(files.length).toBeGreaterThan(300)

    const found = files.flatMap((file) => {
      const full = path.join(ROOT, file)
      // A file deleted and not yet committed is still listed.
      // A link's target is listed under its own path, and a folder is not a file.
      const text = fs.statSync(full, { throwIfNoEntry: false })?.isFile()
        ? fs.readFileSync(full, 'utf8')
        : ''
      return findNames(`${file}\n${text.includes('\0') ? '' : text}`, names)
        .filter((hit) => !ALLOWED[file]?.includes(hash(hit.name)))
        .map((hit) => `${file}:${hit.line - 1}  ${hit.name}`)
    })

    expect(found).toEqual([])
  }, 60_000)
})
