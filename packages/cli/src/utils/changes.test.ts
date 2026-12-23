import { describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import { changelogPath, changesSince } from './changes'

const LOG = `# x

## Unreleased

**Soon it
differs.** And why.

## 1.2.0

### A thing was removed

Text.

## 1.1.0

Plain words. More of them.

## 1.0.0

**Old.**
`

describe('changesSince', () => {
  test('gives the unreleased entry and the versions after the one named, by their leads', () => {
    expect(changesSince(LOG, '1.0.0')).toEqual([
      { version: 'Unreleased', headlines: ['Soon it differs.'] },
      { version: '1.2.0', headlines: ['A thing was removed'] },
      { version: '1.1.0', headlines: ['Plain words.'] },
    ])
  })

  test('gives everything when the old version is unknown', () => {
    expect(changesSince(LOG, null)).toHaveLength(4)
  })

  test('announces the config keys that made projects type them by hand', () => {
    const shipped = changesSince(fs.readFileSync(changelogPath(), 'utf8'), '0.30.2')
    expect(shipped.map((c) => c.version)).toEqual(
      expect.arrayContaining(['0.31.0', '0.33.0', '0.36.0']),
    )
  })
})
