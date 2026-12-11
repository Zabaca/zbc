import { describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  cliBehindEngine,
  readAppStamps,
  readStamp,
  readTemplateStamps,
  STAMP_FILE,
  vendorVintage,
  writeAppStamp,
  writeStamp,
  writeTemplateStamp,
} from './vendor-stamp'

/**
 * The vintage seam: what a project's stamp + its detected distribution mode
 * mean for the lines `zbc apply` prints. Expected strings come from the
 * ticket's requirement, not from re-running the formatter.
 */

describe('vendorVintage', () => {
  test('a subtree project on the CLI version says nothing', () => {
    const v = vendorVintage({
      vendorMode: true,
      cliVersion: '0.14.0',
      stamp: { mode: 'subtree', cliVersion: '0.14.0', coreRef: 'zbc-core-v0.14.0', vendoredAt: '' },
    })
    expect(v.stale).toBe(false)
    expect(v.warnings).toEqual([])
  })

  test('a subtree project behind the CLI names its ref and the fix', () => {
    const v = vendorVintage({
      vendorMode: true,
      cliVersion: '0.14.0',
      stamp: { mode: 'subtree', cliVersion: '0.10.2', coreRef: 'zbc-core-v0.10.2', vendoredAt: '' },
    })
    expect(v.stale).toBe(true)
    const text = v.warnings.join('\n')
    expect(text).toContain('zbc-core-v0.10.2')
    expect(text).toContain('0.14.0')
    expect(text).toContain('zbc update')
  })

  test('a subtree project with no stamp reports an unknown vintage', () => {
    const v = vendorVintage({ vendorMode: true, cliVersion: '0.14.0', stamp: null })
    expect(v.stale).toBe(true)
    expect(v.warnings.join('\n')).toContain('unknown')
  })

  test('copy mode warns on every apply, even on the current CLI version', () => {
    const v = vendorVintage({
      vendorMode: false,
      cliVersion: '0.14.0',
      stamp: { mode: 'copy', cliVersion: '0.14.0', vendoredAt: '' },
    })
    const text = v.warnings.join('\n')
    expect(text).toContain('copy mode')
    expect(text).toContain('zbc init --subtree')
  })
})

describe('the stamp on disk', () => {
  test('round-trips at the project root, outside the subtree prefix', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-'))
    try {
      await writeStamp(root, { mode: 'subtree', cliVersion: '0.14.0', coreRef: 'zbc-core-v0.14.0' })
      expect(STAMP_FILE.startsWith('vendor/')).toBe(false)
      expect(fs.existsSync(path.join(root, STAMP_FILE))).toBe(true)
      const stamp = await readStamp(root)
      expect(stamp?.coreRef).toBe('zbc-core-v0.14.0')
      expect(stamp?.vendoredAt).toBeString()
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  test('a corrupt stamp reads as absent rather than throwing', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-'))
    try {
      fs.writeFileSync(path.join(root, STAMP_FILE), '{not json')
      expect(await readStamp(root)).toBeNull()
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('the zbc repo itself', () => {
  test('says nothing when the engine is symlinked into the templates it develops', () => {
    const v = vendorVintage({
      vendorMode: false,
      cliVersion: '0.14.0',
      stamp: null,
      engineIsLinked: true,
    })
    expect(v.stale).toBe(false)
    expect(v.warnings).toEqual([])
  })
})

describe('a subtree project whose vendoring did not land', () => {
  test('is told the prefix is missing, not that it should try subtree mode', () => {
    const v = vendorVintage({
      vendorMode: false,
      cliVersion: '0.15.0',
      stamp: {
        mode: 'subtree',
        cliVersion: '0.15.0',
        coreRef: 'zbc-core-v0.15.0',
        vendoredAt: '',
      },
    })
    expect(v.stale).toBe(true)
    const text = v.warnings.join('\n')
    expect(text).toContain('vendor/zbc')
    expect(text).not.toContain('zbc init --subtree')
  })
})

describe('prerelease CLI builds', () => {
  test('a 0.15.0 stamp under a 0.15.0-rc.1 CLI is not silently called current', () => {
    const v = vendorVintage({
      vendorMode: true,
      cliVersion: '0.15.0-rc.1',
      stamp: { mode: 'subtree', cliVersion: '0.15.0', coreRef: 'zbc-core-v0.15.0', vendoredAt: '' },
    })
    expect(v.warnings.length).toBeGreaterThan(0)
  })
})

describe('cliBehindEngine: an action is refused under a CLI older than the vendored engine', () => {
  const stamp = (cliVersion: string) => ({ mode: 'copy' as const, cliVersion, vendoredAt: '' })

  test('an older CLI is refused, with the version to run named', () => {
    const why = cliBehindEngine({ cliVersion: '0.27.0', stamp: stamp('0.29.0') })
    expect(why).toContain('zbc v0.27.0 is older than the engine')
    expect(why).toContain('bunx @zabaca/zbc@0.29.0 run')
  })

  test('the same or a newer CLI, an unstamped project and this repo itself are not', () => {
    expect(cliBehindEngine({ cliVersion: '0.29.0', stamp: stamp('0.29.0') })).toBeNull()
    expect(cliBehindEngine({ cliVersion: '0.30.0', stamp: stamp('0.29.0') })).toBeNull()
    expect(cliBehindEngine({ cliVersion: '0.27.0', stamp: null })).toBeNull()
    expect(
      cliBehindEngine({ cliVersion: '0.27.0', stamp: stamp('0.29.0'), engineIsLinked: true }),
    ).toBeNull()
  })
})

/** A throwaway project root, removed after `body`. */
async function inProject(body: (root: string) => Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-'))
  try {
    await body(root)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

const readJson = (root: string) =>
  JSON.parse(fs.readFileSync(path.join(root, STAMP_FILE), 'utf8')) as Record<string, unknown>

describe('the stamp of an app template copied once', () => {
  test('records the CLI that copied it, the commit its templates were, and where it landed', async () => {
    await inProject(async (root) => {
      await writeTemplateStamp(root, 'key-broker', {
        cliVersion: '0.34.0',
        commit: 'a'.repeat(40),
        path: 'packages/key-broker',
        copiedAt: '2026-12-10T00:00:00.000Z',
      })
      expect(readJson(root)).toEqual({
        templates: {
          'key-broker': {
            cliVersion: '0.34.0',
            commit: 'a'.repeat(40),
            path: 'packages/key-broker',
            copiedAt: '2026-12-10T00:00:00.000Z',
          },
        },
      })
      expect(await readTemplateStamps(root)).toMatchObject({
        'key-broker': { cliVersion: '0.34.0', path: 'packages/key-broker' },
      })
    })
  })

  test('a CLI that does not know its commit records the copy without one', async () => {
    await inProject(async (root) => {
      await writeTemplateStamp(root, 'secret-relay', {
        cliVersion: '0.33.0',
        commit: undefined,
        path: 'packages/secret-relay',
      })
      const stamped = (await readTemplateStamps(root))['secret-relay']
      expect(stamped?.cliVersion).toBe('0.33.0')
      expect(stamped).not.toHaveProperty('commit')
    })
  })

  test('leaves the engine stamp and the pulled apps as they were, and they leave it', async () => {
    await inProject(async (root) => {
      await writeStamp(root, { mode: 'subtree', cliVersion: '0.33.0', coreRef: 'zbc-core-v0.33.0' })
      await writeAppStamp(root, 'space', { url: 'u', ref: 'v1.0.0', commit: 'c' })
      const before = readJson(root)
      await writeTemplateStamp(root, 'key-broker', {
        cliVersion: '0.34.0',
        path: 'packages/key-broker',
      })
      expect(readJson(root)).toMatchObject({ ...before, templates: { 'key-broker': {} } })

      // An update of the engine rewrites its half, and the templates' half stays.
      await writeStamp(root, { mode: 'subtree', cliVersion: '0.34.0', coreRef: 'zbc-core-v0.34.0' })
      expect(Object.keys(await readTemplateStamps(root))).toEqual(['key-broker'])
      expect(Object.keys(await readAppStamps(root))).toEqual(['space'])
      expect((await readStamp(root))?.coreRef).toBe('zbc-core-v0.34.0')

      // So does a pull of an app.
      await writeAppStamp(root, 'space', { url: 'u', ref: 'v1.1.0', commit: 'd' })
      expect(Object.keys(await readTemplateStamps(root))).toEqual(['key-broker'])
    })
  })

  test('a project with no template copies writes exactly the stamp it always did', async () => {
    await inProject(async (root) => {
      await writeStamp(root, {
        mode: 'copy',
        cliVersion: '0.33.0',
        vendoredAt: '2026-12-01T00:00:00.000Z',
      })
      expect(fs.readFileSync(path.join(root, STAMP_FILE), 'utf8')).toBe(
        '{\n  "mode": "copy",\n  "cliVersion": "0.33.0",\n  "vendoredAt": "2026-12-01T00:00:00.000Z"\n}\n',
      )
      await writeAppStamp(root, 'space', { url: 'u', ref: 'v1', commit: 'c', vendoredAt: 'T' })
      expect(Object.keys(readJson(root))).toEqual(['mode', 'cliVersion', 'vendoredAt', 'apps'])
    })
  })

  test('a stamp that cannot be read is refused, not written over', async () => {
    await inProject(async (root) => {
      fs.writeFileSync(path.join(root, STAMP_FILE), '{not json')
      await expect(
        writeTemplateStamp(root, 'key-broker', { cliVersion: '0.34.0', path: 'x' }),
      ).rejects.toThrow(/not valid JSON/)
      expect(fs.readFileSync(path.join(root, STAMP_FILE), 'utf8')).toBe('{not json')
    })
  })

  test('an entry that is missing its CLI version or its path reads as absent', async () => {
    await inProject(async (root) => {
      fs.writeFileSync(
        path.join(root, STAMP_FILE),
        JSON.stringify({ templates: { a: { path: 'p' }, b: { cliVersion: '1' }, c: null } }),
      )
      expect(await readTemplateStamps(root)).toEqual({})
    })
  })
})
