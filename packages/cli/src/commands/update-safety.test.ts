import { afterEach, describe, expect, test } from 'bun:test'
import { spawn, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import pkg from '../../package.json' with { type: 'json' }
import {
  clean,
  CLI,
  commit,
  consumerOf,
  head,
  makeCore,
  makeRepo,
  moduleAt,
  read,
  release,
  removeRepos,
  sh,
  squashEverything,
  TEMPLATES,
  tmpdir,
  update,
  VENDORED,
  write,
  zbc,
} from './update-fixtures'

/**
 * What `zbc update` may never cost a project: a file it was not shown, a link's
 * target, a git operation under way, a version already reached, another
 * project's workflow, and an edit replaced without being named.
 */

afterEach(removeRepos)

const WORKFLOW = '.github/workflows/production.yml'
const mergeHead = (cwd: string) =>
  spawnSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd }).status === 0

function copyProject(): string {
  const consumer = makeRepo('consumer-')
  expect(zbc(consumer, ['init', 'testproj']).status).toBe(0)
  commit(consumer, 'scaffold')
  return consumer
}

function hook(consumer: string, body: string): void {
  const file = path.join(consumer, '.git/hooks/pre-merge-commit')
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
}

describe('edits git was told not to see', () => {
  for (const flag of ['--assume-unchanged', '--skip-worktree']) {
    test(`are never at risk: the update does not start (${flag})`, () => {
      const core = makeCore()
      const consumer = consumerOf(core)
      write(consumer, 'local.env', 'KEY=\n')
      commit(consumer, 'env')
      sh(consumer, `git update-index ${flag} local.env`)
      write(consumer, 'local.env', 'KEY=secret\n')

      const res = update(consumer, path.join(core, 'unreachable'))

      expect(res.status).not.toBe(0)
      expect(res.out).toContain('local.env')
      expect(read(consumer, 'local.env')).toBe('KEY=secret\n')
    })
  }
})

describe('a git operation under way', () => {
  test('is refused and left as it is', () => {
    const core = makeCore()
    const consumer = consumerOf(core)
    sh(consumer, 'git checkout -qb side && git commit -q --allow-empty -m side')
    sh(consumer, 'git checkout -q main && git commit -q --allow-empty -m main')
    sh(consumer, 'git merge -q --no-commit --no-ff -s ours side')
    release(core, moduleAt('two'))

    const res = update(consumer, core)

    expect(res.status).not.toBe(0)
    expect(res.out).toContain('a merge is in progress')
    expect(mergeHead(consumer)).toBe(true)
  })
})

describe('a run that does not finish', () => {
  test('killed mid-pull, the next one prints the way back, which works', async () => {
    const core = makeCore()
    const consumer = consumerOf(core)
    release(core, moduleAt('two'))
    const before = head(consumer)
    hook(consumer, 'kill -9 0')
    const args = [CLI, 'update', '--core-url', core, '--core-ref', 'main']
    // Its own process group, so the hook's kill takes the whole run and nothing else.
    const child = spawn('bun', args, { cwd: consumer, detached: true, stdio: 'ignore' })
    await new Promise((done) => child.on('exit', done))
    fs.rmSync(path.join(consumer, '.git/hooks/pre-merge-commit'))
    expect(clean(consumer)).not.toBe('')

    const res = update(consumer, core)

    expect(res.status).not.toBe(0)
    expect(res.out).toContain('stopped part way')
    const command = /^ {4}(git .*reset --keep .*)$/m.exec(res.out)![1]!
    sh(consumer, command)
    expect(head(consumer)).toBe(before)
    expect(clean(consumer)).toBe('')
    expect(update(consumer, core).status).toBe(0)
    expect(read(consumer, VENDORED)).toBe(moduleAt('two'))
  })

  test('that cannot put the tree back says so in a sentence, with the way back', () => {
    const core = makeCore()
    const consumer = consumerOf(core)
    release(core, moduleAt('two'))
    // Stands in for a full disk: git can no longer write.
    hook(consumer, 'touch "$(git rev-parse --git-dir)/index.lock"; exit 1')

    const res = update(consumer, core)

    expect(res.status).not.toBe(0)
    expect(res.out).toContain('The tree could not be put back')
    expect(res.out).toContain('git reset --keep')
    expect(res.out).not.toMatch(/^\s+at /m)
  })
})

describe('a project that has pulled further than this CLI', () => {
  test('by hand, is not taken back by running the same command again', () => {
    const core = makeCore()
    const consumer = consumerOf(core)
    release(core, moduleAt('two'))
    sh(core, `git tag zbc-core-v${pkg.version}`)
    release(core, moduleAt('three'))
    sh(consumer, `git subtree pull -q --prefix=vendor/zbc ${core} main --squash`)
    const before = head(consumer)

    const res = zbc(consumer, ['update', '--core-url', core])

    expect(res.status).not.toBe(0)
    expect(res.out).toContain('older than what this project last pulled')
    expect(head(consumer)).toBe(before)
    expect(read(consumer, VENDORED)).toBe(moduleAt('three'))
  })

  test('is told the version to run after merging a conflict', () => {
    const core = makeCore()
    const consumer = consumerOf(core)
    write(consumer, VENDORED, moduleAt('mine'))
    commit(consumer, 'edit')
    release(core, moduleAt('two'))

    const res = update(consumer, core)

    expect(res.status).not.toBe(0)
    expect(res.out).toContain(`bunx @zabaca/zbc@${pkg.version} update --core-url ${core}`)
  })
})

describe('a symbolic link', () => {
  test('in a copy is not written through, and is named', () => {
    const consumer = copyProject()
    const config = 'packages/infra/src/config.ts'
    const mine = `// kept elsewhere\n${read(consumer, config)}`
    const outside = tmpdir('outside-')
    write(outside, 'config.ts', mine)
    fs.rmSync(path.join(consumer, config))
    fs.symlinkSync(path.join(outside, 'config.ts'), path.join(consumer, config))
    commit(consumer, 'link')

    const res = zbc(consumer, ['update'])

    expect(res.status).toBe(0)
    expect(read(outside, 'config.ts')).toBe(mine)
    expect(res.out).toContain(`${config}: a symbolic link`)
  })

  test('to a manifest is not written through either', () => {
    const consumer = copyProject()
    const manifest = '{ "devDependencies": { "@zabaca/zbc": "0.0.1" } }\n'
    const outside = tmpdir('outside-')
    write(outside, 'package.json', manifest)
    fs.mkdirSync(path.join(consumer, 'packages/linked'), { recursive: true })
    fs.symlinkSync(
      path.join(outside, 'package.json'),
      path.join(consumer, 'packages/linked/package.json'),
    )
    commit(consumer, 'link')

    const res = zbc(consumer, ['update'])

    expect(res.status).toBe(0)
    expect(read(outside, 'package.json')).toBe(manifest)
    expect(res.out).toMatch(/packages\/linked\/package\.json:1 .*symbolic link/)
  })
})

describe('a tracked manifest that is not on disk', () => {
  test('does not stop the update: a sparse checkout, a broken link', () => {
    const consumer = copyProject()
    write(consumer, 'packages/sparse/package.json', '{}\n')
    fs.mkdirSync(path.join(consumer, 'packages/broken'), { recursive: true })
    fs.symlinkSync('/nowhere/at/all', path.join(consumer, 'packages/broken/package.json'))
    commit(consumer, 'manifests')
    sh(consumer, 'git update-index --skip-worktree packages/sparse/package.json')
    fs.rmSync(path.join(consumer, 'packages/sparse/package.json'))

    const res = zbc(consumer, ['update'])

    expect(res.status).toBe(0)
  })
})

describe('engine files older than the rest', () => {
  test('are not reported as edits of the project', () => {
    const core = makeCore()
    const consumer = consumerOf(core)
    release(core, moduleAt('two'))
    const two = head(core)
    write(core, 'src/other.ts', 'export const other = 1\n')
    commit(core, 'three')
    // The stamp is ahead of the files, and no trailer is left to say otherwise.
    const stamp = JSON.parse(read(consumer, '.zbc-vendor.json'))
    write(consumer, '.zbc-vendor.json', JSON.stringify({ ...stamp, coreRef: two }))
    commit(consumer, 'stamp ahead')
    squashEverything(consumer, false)

    const res = update(consumer, core)

    expect(res.status).toBe(0)
    expect(res.out).toContain(`${VENDORED}: reads as an older release`)
    expect(res.out).not.toContain(`${VENDORED}: your edit`)
  })
})

describe('what a pin never does', () => {
  test('move back a workflow that is ahead', () => {
    const consumer = copyProject()
    const workflow = 'steps:\n  - run: bunx @zabaca/zbc@999.0.0-rc-1 apply production\n'
    write(consumer, WORKFLOW, workflow)
    commit(consumer, 'ahead')

    const res = zbc(consumer, ['update'])

    expect(read(consumer, WORKFLOW)).toBe(workflow)
    expect(res.out).toMatch(/production\.yml:2 .*newer than this CLI/)
  })

  test('move another project’s workflow', () => {
    const consumer = copyProject()
    const sibling =
      'defaults:\n  run:\n    working-directory: other\nsteps:\n  - run: bunx @zabaca/zbc apply\n'
    write(consumer, 'other/zbc.config.ts', 'export default {}\n')
    write(consumer, '.github/workflows/other.yml', sibling)
    write(consumer, WORKFLOW, 'steps:\n  - run: bunx @zabaca/zbc apply production\n')
    commit(consumer, 'two projects')

    const res = zbc(consumer, ['update'])

    expect(read(consumer, '.github/workflows/other.yml')).toBe(sibling)
    expect(read(consumer, WORKFLOW)).toContain(`@zabaca/zbc@${pkg.version} apply`)
    expect(res.out).toMatch(/other\.yml:5 .*another zbc project/)
  })

  test('leave a floating call unmoved and unsaid', () => {
    const consumer = copyProject()
    write(
      consumer,
      WORKFLOW,
      [
        'steps:',
        '  - run: bunx @zabaca/zbc@latest apply production',
        '  - run: bun x @zabaca/zbc list production',
        '  - run: bunx @zabaca/zbc@^0.1 list production',
        '  - run: bunx @zabaca/zbc@latest update',
        '',
      ].join('\n'),
    )
    const action = '.github/actions/deploy/action.yml'
    write(consumer, action, 'runs:\n  steps:\n    - run: npx -y @zabaca/zbc apply production\n')
    write(
      consumer,
      'packages/ranged/package.json',
      '{ "dependencies": { "@zabaca/zbc": "^0.1.0" } }\n',
    )
    // A message naming the form of a call is not a call.
    write(consumer, 'scripts/say.ts', "say('bunx @zabaca/zbc@<that version> run')\n")
    commit(consumer, 'floating')

    const res = zbc(consumer, ['update'])

    const workflow = read(consumer, WORKFLOW)
    expect(workflow).toContain(`bunx @zabaca/zbc@${pkg.version} apply`)
    expect(workflow).toContain(`bun x @zabaca/zbc@${pkg.version} list`)
    expect(workflow).toContain('bunx @zabaca/zbc@latest update')
    expect(read(consumer, action)).toContain(`npx -y @zabaca/zbc@${pkg.version} apply`)
    expect(res.out).toMatch(/production\.yml:4 .*not an exact version/)
    expect(res.out).toMatch(/ranged\/package\.json:1 .*not an exact version/)
    expect(res.out).not.toMatch(/production\.yml:5 /)
    expect(res.out).not.toContain('scripts/say.ts')
  })
})

describe('everything of the project’s that is replaced is named', () => {
  const note = (file: string) =>
    `// why we do this\n${fs.readFileSync(path.join(TEMPLATES, file), 'utf8')}`

  test('a comment it rewrote, which reads to the refresh like our own file', () => {
    const consumer = copyProject()
    write(consumer, 'packages/infra/src/types.ts', note('src/types.ts'))
    commit(consumer, 'a note')

    const res = zbc(consumer, ['update'])

    expect(res.status).toBe(0)
    expect(res.out).toContain('packages/infra/src/types.ts: changed here since it was vendored')
  })

  test('an edit a flag replaced', () => {
    const consumer = copyProject()
    write(consumer, 'packages/infra/src/types.ts', 'export const mine = 1\n')
    commit(consumer, 'an edit')

    const res = zbc(consumer, ['update', '--overwrite-edits'])

    expect(res.status).toBe(0)
    expect(res.out).toContain('packages/infra/src/types.ts: your edit, replaced')
  })

  test('and a second run with nothing new changes nothing', () => {
    const consumer = copyProject()
    expect(zbc(consumer, ['update']).status).toBe(0)
    if (clean(consumer)) commit(consumer, 'updated')

    expect(zbc(consumer, ['update']).status).toBe(0)

    expect(clean(consumer)).toBe('')
  })
})
