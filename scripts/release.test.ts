import { describe, expect, test } from 'bun:test'
import { AGENT, type Run, type State, ZBC, publishedVersions, step, tagNames } from './release'

const released: State = {
  version: '0.38.0',
  tags: ['zbc-cli-v0.37.2', 'zbc-cli-v0.38.0'],
  coreTags: ['zbc-core-v0.37.2', 'zbc-core-v0.38.0'],
  published: ['0.37.2', '0.38.0'],
}
const raised: State = { ...released, version: '0.39.0' }
const main: Run = { sha: 'abc123', onMain: true, dry: false }

const parts = (state: State, run: Run = main, pkg = ZBC) => {
  const { tag, core, publish } = step(pkg, state, run)
  return { tag, core, publish }
}
const nothing = { tag: false, core: false, publish: false }
const everything = { tag: true, core: true, publish: true }

describe('step', () => {
  test('a version that did not move releases nothing', () => {
    expect(parts(released)).toEqual(nothing)
  })

  test('a raised version is tagged, tagged in zbc-core and published, from its tag', () => {
    expect(step(ZBC, raised, main)).toMatchObject({
      version: '0.39.0',
      releaseTag: 'zbc-cli-v0.39.0',
      ref: 'refs/tags/zbc-cli-v0.39.0',
      ...everything,
    })
  })

  // The upload failed, or npm is still holding the version and does not list it.
  test('a tagged version npm does not list is only uploaded, built from the tag', () => {
    const state = {
      ...raised,
      tags: [...raised.tags, 'zbc-cli-v0.39.0'],
      coreTags: [...raised.coreTags, 'zbc-core-v0.39.0'],
    }
    expect(step(ZBC, state, main)).toMatchObject({
      tag: false,
      core: false,
      publish: true,
      ref: 'refs/tags/zbc-cli-v0.39.0',
    })
  })

  test('a run that stopped after the tag does the rest and no second tag', () => {
    const state = { ...raised, tags: [...raised.tags, 'zbc-cli-v0.39.0'] }
    expect(parts(state)).toEqual({ tag: false, core: true, publish: true })
  })

  // zbc init --subtree and zbc update pin zbc-core-v<cli version> exactly.
  test('a published version with no zbc-core tag gets one', () => {
    expect(parts({ ...released, coreTags: [] })).toEqual({
      tag: false,
      core: true,
      publish: false,
    })
  })

  test('a version npm has and no tag names is left alone', () => {
    const agent = { version: '0.2.0', tags: [], coreTags: [], published: ['0.1.0', '0.2.0'] }
    expect(parts(agent, main, AGENT)).toEqual(nothing)
  })

  test('the agent goes by its own version and has no zbc-core tag', () => {
    const agent = { version: '0.3.0', tags: [], coreTags: [], published: ['0.2.0'] }
    expect(step(AGENT, agent, main)).toMatchObject({
      releaseTag: 'agent-v0.3.0',
      tag: true,
      core: false,
      publish: true,
    })
  })

  test('a branch is refused a release, and passes when there is none to make', () => {
    const branch = { ...main, onMain: false }
    expect(() => step(ZBC, raised, branch)).toThrow('from main only')
    expect(parts(released, branch)).toEqual(nothing)
  })

  test('a lower version than a released one is refused', () => {
    expect(() => step(ZBC, { ...released, version: '0.37.3' }, main)).toThrow('lower than 0.38.0')
  })

  test('going back to a released version releases nothing', () => {
    expect(parts({ ...released, version: '0.37.2' })).toEqual(nothing)
  })

  test('a zbc-core tag that no tag here accounts for is refused', () => {
    const state = { ...raised, coreTags: [...raised.coreTags, 'zbc-core-v0.39.0'] }
    expect(() => step(ZBC, state, main)).toThrow('zbc-core already has zbc-core-v0.39.0')
  })

  test('a version npm would treat as a prerelease, or not as a version, is refused', () => {
    expect(() => step(ZBC, { ...released, version: '0.39.0-rc.1' }, main)).toThrow()
    expect(() => step(ZBC, { ...released, version: 'v0.39.0' }, main)).toThrow()
  })

  test('versions are compared as numbers', () => {
    const state = { ...released, version: '0.100.0' }
    expect(parts(state)).toEqual(everything)
  })

  test('a dry run goes through a whole release of the next patch, from the commit, anywhere', () => {
    expect(step(ZBC, released, { ...main, onMain: false, dry: true })).toMatchObject({
      version: '0.38.1',
      ref: 'abc123',
      ...everything,
    })
  })

  test('a dry run takes its patch above every release', () => {
    const state = { ...released, version: '0.37.2' }
    expect(step(ZBC, state, { ...main, dry: true }).version).toBe('0.38.1')
  })
})

test('tagNames reads the names, once each', () => {
  const out = 'aaa\trefs/tags/zbc-cli-v0.38.0\nbbb\trefs/tags/v1\nccc\trefs/tags/v1^{}\n'
  expect(tagNames(out)).toEqual(['zbc-cli-v0.38.0', 'v1'])
  expect(tagNames('')).toEqual([])
})

const fails = (stderr: string) => () => {
  throw Object.assign(new Error('npm view failed'), { stdout: '', stderr })
}

describe('publishedVersions', () => {
  test('reads a list, and the bare string npm prints for one version', () => {
    expect(publishedVersions(() => '["0.1.0","0.2.0"]')).toEqual(['0.1.0', '0.2.0'])
    expect(publishedVersions(() => '"0.1.0"')).toEqual(['0.1.0'])
  })

  test('a package npm has never seen has none', () => {
    expect(publishedVersions(fails('npm error code E404'))).toEqual([])
  })

  test('a registry that cannot be asked stops the run', () => {
    expect(() => publishedVersions(fails('npm error code ECONNRESET'))).toThrow()
  })
})
