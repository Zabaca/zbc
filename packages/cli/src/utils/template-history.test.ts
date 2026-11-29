import { describe, expect, test } from 'bun:test'
import { currentFingerprints } from '../../../../scripts/template-history'
import { fingerprint, loadTemplateHistory, normalize } from './template-history'

describe('fingerprint', () => {
  const ours = `import { z } from 'zod'\n\n/** What it does. */\nexport const a = { one: 1, two: 2 }\n`

  test("a formatter and a reworded comment do not make a file the consumer's", () => {
    const theirs = `import {\n  z,\n} from "zod";\n// said another way\nexport const a = {\n  one: 1,\n  two: 2,\n};\n`
    expect(fingerprint(theirs)).toBe(fingerprint(ours))
  })

  test('a changed value does', () => {
    expect(fingerprint(ours.replace('two: 2', 'two: 3'))).not.toBe(fingerprint(ours))
  })

  test('a URL in a string is not read as a comment', () => {
    const a = `fetch('https://api.example.com/v4/zones/' + id)`
    const b = `fetch('https://api.example.com/v4/accounts/' + id)`
    expect(normalize(a)).not.toBe(normalize(b))
  })
})

describe('templates/history.json', () => {
  test('lists every file the templates ship today', () => {
    // A template changed without `bun scripts/template-history.ts` leaves the
    // next release unable to recognise this revision in a consumer's repo: it
    // would call the consumer's unedited copy an edit and refuse to refresh it.
    const history = loadTemplateHistory()
    const unlisted: string[] = []
    for (const [unit, prints] of currentFingerprints()) {
      const known = new Set(
        unit === 'src' ? history.src : (history.modules[unit.slice('module:'.length)] ?? []),
      )
      if ([...prints].some((print) => !known.has(print))) unlisted.push(unit)
    }
    expect(unlisted, 'run: bun scripts/template-history.ts').toEqual([])
  })
})
