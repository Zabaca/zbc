import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import pkg from '../../package.json' with { type: 'json' }
import {
  clean,
  commit,
  consumerOf,
  head,
  makeCore,
  makeRepo,
  reformatted,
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
 * `zbc update` on the shapes real projects were in when it failed them: a
 * history a squash merge rewrote, a file taken early from a later release, an
 * edit of the project's own, a second copied engine. A local repository stands
 * in for zbc-core; the CLI is run as a project runs it.
 */

afterEach(removeRepos)

describe('a subtree whose squash commit a squash merge dropped', () => {
  for (const [name, keepTrailers] of [
    ['with the trailers left in the message', true],
    ['with no trailer anywhere, from the stamp', false],
  ] as const) {
    test(`is linked again and updated, keeping the project's edit: ${name}`, () => {
      const core = makeCore()
      const consumer = consumerOf(core)
      const base = sh(core, 'git rev-parse main').trim()
      // Only a tag or a commit names one version, and init stamped a branch.
      const stamp = JSON.parse(read(consumer, '.zbc-vendor.json'))
      write(consumer, '.zbc-vendor.json', JSON.stringify({ ...stamp, coreRef: base }))
      write(consumer, VENDORED, moduleAt('one', 'mine'))
      commit(consumer, 'edit')
      squashEverything(consumer, keepTrailers)
      release(core, moduleAt('two'))

      const res = update(consumer, core)

      expect(res.out).toContain('squash-merged pull request')
      expect(res.status).toBe(0)
      expect(read(consumer, VENDORED)).toBe(moduleAt('two', 'mine'))
      expect(res.out).toContain(`${VENDORED}: your edit, merged with the new version`)

      // And the next release pulls on the link just made.
      commit(consumer, 'updated')
      release(core, moduleAt('three'))
      const again = update(consumer, core)
      expect(again.status).toBe(0)
      expect(again.out).not.toContain('squash-merged')
      expect(read(consumer, VENDORED)).toBe(moduleAt('three', 'mine'))
    })
  }
})

describe('a fresh clone of a project', () => {
  test('is not taken for one that lost its squash commit', () => {
    const core = makeCore()
    const original = consumerOf(core)
    // The clone holds the squash commit, and not the upstream commit it names.
    const consumer = tmpdir('clone-')
    sh(
      consumer,
      `git clone -q --no-local ${original} . && git config user.email t@t && git config user.name t`,
    )
    release(core, moduleAt('two'))

    const res = update(consumer, core)

    expect(res.status).toBe(0)
    expect(res.out).not.toContain('squash-merged')
    expect(read(consumer, VENDORED)).toBe(moduleAt('two'))
  })
})

describe('a pull that conflicts', () => {
  test('takes the release where the project only copied a later version of the file early', () => {
    const core = makeCore()
    const consumer = consumerOf(core)
    release(core, moduleAt('two'))
    write(consumer, VENDORED, moduleAt('two'))
    commit(consumer, 'take one file early')
    release(core, moduleAt('three'))
    const before = head(consumer)

    const res = update(consumer, core)

    expect(res.status).toBe(0)
    expect(read(consumer, VENDORED)).toBe(moduleAt('three'))
    expect(res.out).toContain(`replaced ${VENDORED}`)
    expect(sh(consumer, 'git ls-files -u')).toBe('')
    // The pull committed it, so a bare `git diff` shows nothing: the report
    // says so, and the command it gives shows the change.
    expect(res.out).toContain('Replaced by the pull, and already committed')
    expect(res.out).not.toContain('this project had changed it')
    const command = /`(git diff [0-9a-f]+ HEAD -- )<file>`/.exec(res.out)?.[1]
    expect(command).toContain(before.slice(0, 7))
    expect(sh(consumer, `${command}${VENDORED}`)).toContain("-export const top = 'two'")
  })

  test("with the project's own edit leaves the tree as it was, naming the file and the command", () => {
    const core = makeCore()
    const consumer = consumerOf(core)
    write(consumer, VENDORED, moduleAt('mine'))
    commit(consumer, 'edit')
    release(core, moduleAt('two'))
    const before = head(consumer)

    const res = update(consumer, core)

    expect(res.status).not.toBe(0)
    expect(res.out).toContain(VENDORED)
    expect(res.out).toContain(`git subtree pull --prefix=vendor/zbc ${core} main --squash`)
    expect(res.out).toContain('Nothing was changed.')
    expect(head(consumer)).toBe(before)
    expect(clean(consumer)).toBe('')
    expect(read(consumer, VENDORED)).toBe(moduleAt('mine'))
    expect(
      spawnSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: consumer }).status,
    ).not.toBe(0)
  })

  test('after the link was rebuilt, takes it back too, and prints a command that works', () => {
    const core = makeCore()
    const consumer = consumerOf(core)
    write(consumer, VENDORED, moduleAt('mine'))
    commit(consumer, 'edit')
    squashEverything(consumer, true)
    release(core, moduleAt('two'))
    const before = head(consumer)

    const res = update(consumer, core)

    expect(res.status).not.toBe(0)
    expect(head(consumer)).toBe(before)
    expect(clean(consumer)).toBe('')
    const command = /^ {4}(git .*subtree pull .*)$/m.exec(res.out)![1]!
    // It stops where a person resolves: a conflict in the one file, not a refusal.
    spawnSync('sh', ['-c', command], { cwd: consumer })
    expect(sh(consumer, 'git diff --name-only --diff-filter=U').trim()).toBe(VENDORED)
  })
})

describe('a pull a hook of the project refuses', () => {
  test("is taken back whole, with the hook's own words", () => {
    const core = makeCore()
    const consumer = consumerOf(core)
    const hook = path.join(consumer, '.git/hooks/pre-merge-commit')
    fs.writeFileSync(hook, '#!/bin/sh\necho no merges here >&2\nexit 1\n', { mode: 0o755 })
    release(core, moduleAt('two'))
    const before = head(consumer)

    const res = update(consumer, core)

    expect(res.status).not.toBe(0)
    expect(res.out).toContain('no merges here')
    expect(res.out).toContain('Nothing was changed.')
    expect(head(consumer)).toBe(before)
    expect(clean(consumer)).toBe('')
  })
})

describe('a copied engine beside the subtree', () => {
  test('is refreshed by the same command', () => {
    const core = makeCore()
    const consumer = consumerOf(core)
    const engine = 'packages/infra/src/define-module.ts'
    // Our own file as a formatter left it: stale in text, not edited.
    const ours = fs.readFileSync(path.join(TEMPLATES, 'src/define-module.ts'), 'utf8')
    write(consumer, engine, reformatted(ours))
    commit(consumer, 'a second engine')

    const res = update(consumer, core)

    expect(res.status).toBe(0)
    expect(read(consumer, engine)).toBe(ours)
  })

  test('that the project edited is left and named, and the subtree still moves', () => {
    const core = makeCore()
    const consumer = consumerOf(core)
    write(consumer, 'packages/infra/src/define-module.ts', 'export const defineModule = 2\n')
    commit(consumer, 'a second engine')
    release(core, moduleAt('two'))

    const res = update(consumer, core)

    expect(res.status).toBe(0)
    expect(res.out).toContain('a copied engine beside vendor/zbc/')
    expect(read(consumer, VENDORED)).toBe(moduleAt('two'))
  })
})

describe('the CLI pin', () => {
  test('moves with the engine, in the manifest and the workflows, and names other versions', () => {
    const core = makeCore()
    const consumer = consumerOf(core)
    const manifest = JSON.parse(read(consumer, 'package.json'))
    manifest.devDependencies = { '@zabaca/zbc': '0.0.1' }
    write(consumer, 'package.json', JSON.stringify(manifest, null, 2))
    write(
      consumer,
      '.github/workflows/production.yml',
      'jobs:\n  a:\n    steps:\n      # bunx @zabaca/zbc apply\n      - run: bunx @zabaca/zbc apply production\n      - run: bunx @zabaca/zbc@0.0.1 list production\n',
    )
    write(consumer, 'scripts/release.mjs', "run('bunx @zabaca/zbc@0.0.2 apply')\n")
    write(
      consumer,
      'infra.test.ts',
      "// bunx @zabaca/zbc apply production\nexpect(help).toContain('bunx @zabaca/zbc apply staging')\nexpect(workflow).toContain('bunx @zabaca/zbc apply production')\n",
    )
    commit(consumer, 'pins')

    const res = update(consumer, core)

    expect(res.status).toBe(0)
    expect(JSON.parse(read(consumer, 'package.json')).devDependencies['@zabaca/zbc']).toBe(
      pkg.version,
    )
    expect(read(consumer, '.github/workflows/production.yml')).toBe(
      `jobs:\n  a:\n    steps:\n      # bunx @zabaca/zbc apply\n      - run: bunx @zabaca/zbc@${pkg.version} apply production\n      - run: bunx @zabaca/zbc@${pkg.version} list production\n`,
    )
    expect(res.out).toContain("scripts/release.mjs:1  run('bunx @zabaca/zbc@0.0.2 apply')")
    // The project's own test compares the workflow with the call as it was.
    expect(res.out).toContain('infra.test.ts:3  expect(workflow)')
    expect(res.out).not.toContain('infra.test.ts:1')
    expect(res.out).not.toContain('infra.test.ts:2')
    expect(res.out).toContain('bun install')
    expect(res.out).toContain(`bunx @zabaca/zbc@${pkg.version} plan <env>`)
  })

  test('a new project is scaffolded on the version that made it', () => {
    const consumer = makeRepo('consumer-')
    expect(zbc(consumer, ['init', 'testproj', '--ci', 'github']).status).toBe(0)
    expect(JSON.parse(read(consumer, 'package.json')).devDependencies['@zabaca/zbc']).toBe(
      pkg.version,
    )
    for (const file of ['production.yml', 'preview.yml']) {
      const body = read(consumer, `.github/workflows/${file}`)
      expect(body).toContain(`bunx @zabaca/zbc@${pkg.version} `)
      expect(body).not.toMatch(/bunx @zabaca\/zbc(?!@)/)
    }
  })

  test('an existing workspace takes the pin beside what it declares', () => {
    const consumer = makeRepo('consumer-')
    write(consumer, 'package.json', '{\n\t"name": "host",\n\t"workspaces": ["packages/*"]\n}\n')
    expect(zbc(consumer, ['init', 'testproj']).status).toBe(0)
    expect(read(consumer, 'package.json')).toContain('\n\t"devDependencies"')
    expect(JSON.parse(read(consumer, 'package.json')).devDependencies['@zabaca/zbc']).toBe(
      pkg.version,
    )
  })

  test('a CLI older than the engine does not take it backwards', () => {
    const core = makeCore()
    const consumer = consumerOf(core)
    const stamp = JSON.parse(read(consumer, '.zbc-vendor.json'))
    write(consumer, '.zbc-vendor.json', JSON.stringify({ ...stamp, cliVersion: '999.0.0' }))
    commit(consumer, 'ahead')
    const before = head(consumer)

    const res = zbc(consumer, ['update', '--core-url', core])

    expect(res.status).not.toBe(0)
    expect(res.out).toContain('bunx @zabaca/zbc@latest update')
    expect(head(consumer)).toBe(before)
  })
})
