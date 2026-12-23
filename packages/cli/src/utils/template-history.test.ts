import { describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { currentFingerprints } from '../../../../scripts/template-history'
import { reformatted, removeRepos, TEMPLATES } from '../commands/update-fixtures'
import { loadTemplateHistory, printsOf, published } from './template-history'

const ours = `import { z } from 'zod'

/**
 * What it does.
 */
export const a = { one: 1, two: 2 }

export function skip(key: string) {
  const glob = 'a/*'
  if (key) return glob
  return '*/ done'
}
`
const prints = printsOf(ours, 'a.ts')
const same = (theirs: string, file = 'a.ts') => published(theirs, file, prints)

describe('whether a file is one of ours', () => {
  test('line endings do not count', () => {
    expect(same(ours.replaceAll('\n', '\r\n'))).toBe(true)
  })

  test('a formatter does not make a file the consumer’s', () => {
    const theirs = reformatted(ours)
    removeRepos()
    expect(theirs).not.toBe(ours)
    expect(same(theirs)).toBe(true)
  })

  for (const [name, from, to] of [
    ['a changed value', 'two: 2', 'two: 3'],
    ['a reworded comment', 'What it does.', 'What we made it do.'],
    ['a comment of its own', 'export const a', '// why we differ\nexport const a'],
    ['a comment moved', "const glob = 'a/*'\n", "const glob = 'a/*' // What it does.\n"],
    // A pattern that reads comments takes all of this for one, and hides it.
    ['code between a `/*` and a `*/` in strings', 'if (key) return', 'if (!key) return'],
    ['a space inside a string', "'*/ done'", "'*/  done'"],
    ['a statement switched off', 'if (key) return glob', 'if (key);\n  return glob'],
    ['a line break that ends a statement early', 'return glob', 'return\n  glob'],
    ['code that does not parse', 'return glob', 'return (glob'],
  ] as const) {
    test(`${name} does`, () => {
      expect(ours).toContain(from)
      expect(same(ours.replace(from, to))).toBe(false)
    })
  }

  test('a file that is not code is ours only as it was', () => {
    const notes = printsOf('one  two\n', 'notes.txt')
    expect(published('one  two\r\n', 'notes.txt', notes)).toBe(true)
    expect(published('one two\n', 'notes.txt', notes)).toBe(false)
  })

  test('every file the templates ship stays ours however it is formatted', () => {
    const history = loadTemplateHistory()
    const files = (fs.readdirSync(TEMPLATES, { recursive: true }) as string[]).filter(
      (rel) => /^(src|modules)\/.*(?<!\.test)\.ts$/.test(rel) && !rel.includes('node_modules'),
    )
    expect(files.length).toBeGreaterThan(30)
    const lost = files.filter((rel) => {
      const theirs = reformatted(fs.readFileSync(path.join(TEMPLATES, rel), 'utf8'))
      const [sub, name] = rel.split('/')
      return !published(theirs, rel, sub === 'src' ? history.src : history.modules[name!]!)
    })
    removeRepos()
    expect(lost).toEqual([])
  }, 60_000)
})

describe('templates/history.json', () => {
  test('lists every file the templates ship today', () => {
    // A template changed without `bun scripts/template-history.ts` leaves the
    // next release unable to recognise this revision in a consumer's repo: it
    // would call the consumer's unedited copy an edit and refuse to refresh it.
    const history = loadTemplateHistory()
    const unlisted: string[] = []
    for (const [key, found] of currentFingerprints()) {
      const [kind, unit] = key.split(' ') as ['exact' | 'shape', string]
      const known = unit === 'src' ? history.src : history.modules[unit.slice('module:'.length)]
      if ([...found].some((print) => !known?.[kind].includes(print))) unlisted.push(key)
    }
    expect(unlisted, 'run: bun scripts/template-history.ts').toEqual([])
  })
})
