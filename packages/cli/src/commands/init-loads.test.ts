import { afterEach, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { commit, makeRepo, removeRepos, sh, TEMPLATES, tmpdir, write, zbc } from './update-fixtures'

/**
 * A project straight out of `zbc init` has to load. These run a real `bun
 * install`, so they need the network or a warm cache: the layout an install
 * leaves behind is the thing under test, and no fixture can stand in for it.
 */

const TIMEOUT = 240_000

afterEach(removeRepos)

/** zbc-core as published: this checkout's `templates/infra`, committed on its own. */
function core(): string {
  const repo = makeRepo('core-')
  fs.cpSync(TEMPLATES, repo, {
    recursive: true,
    filter: (from) => path.basename(from) !== 'node_modules',
  })
  commit(repo, 'core')
  return repo
}

function ok(cwd: string, args: string[]): string {
  const res = zbc(cwd, args)
  expect(res.status, res.out).toBe(0)
  return res.out
}

/**
 * Add one module with nothing beyond the engine's own dependency and one with a
 * dependency of its own, give each environment an instance, and load them all.
 */
function loadsEveryEnvironment(project: string, modules: string): void {
  sh(project, 'bun install')
  ok(project, ['list', 'production'])

  const instances = {
    production: ['r2', 'r2Module', "{ bucketName: 'b', accountId: '0'.repeat(32) }"],
    preview: ['turso', 'tursoModule', "{ orgName: 'o', dbName: 'd' }"],
  }
  for (const [env, [module, value, config]] of Object.entries(instances)) {
    ok(project, ['add', module!, '--no-prompt'])
    write(
      project,
      `packages/infra/environments/${env}/${module}-one.ts`,
      `import { ${value} } from '${modules}/${module}'\n\nexport default ${value}.instance({ name: '${module}-one', config: ${config} })\n`,
    )
  }
  sh(project, 'bun install')

  const environments = fs.readdirSync(path.join(project, 'packages/infra/environments'))
  expect(environments.toSorted()).toEqual(Object.keys(instances).toSorted())
  for (const [env, [module]] of Object.entries(instances)) {
    expect(ok(project, ['list', env])).toContain(`${module}-one`)
  }
}

const COPIED = '../../modules'
const VENDORED = '../../../../vendor/zbc/modules'

describe('a fresh zbc init loads', () => {
  test(
    'with the engine and modules copied in',
    () => {
      const project = tmpdir('fresh-')
      ok(project, ['init', 'testproj', '--no-sops'])
      loadsEveryEnvironment(project, COPIED)
    },
    TIMEOUT,
  )

  test(
    'in a workspace that was already there',
    () => {
      const project = tmpdir('workspace-')
      write(project, 'package.json', '{ "name": "host", "workspaces": ["packages/*"] }\n')
      ok(project, ['init', 'testproj', '--no-sops'])
      loadsEveryEnvironment(project, COPIED)
    },
    TIMEOUT,
  )

  test(
    'with zbc-core vendored as a subtree',
    () => {
      const project = makeRepo('subtree-')
      ok(project, [
        'init',
        'testproj',
        '--no-sops',
        '--subtree',
        '--core-url',
        core(),
        '--core-ref',
        'main',
      ])
      loadsEveryEnvironment(project, VENDORED)
    },
    TIMEOUT,
  )

  test('a subtree in an existing workspace is told what its install needs', () => {
    const project = makeRepo('subtree-host-')
    write(project, 'package.json', '{ "name": "host", "workspaces": ["packages/*"] }\n')
    commit(project, 'host')
    const out = ok(project, [
      'init',
      'testproj',
      '--no-sops',
      '--subtree',
      '--core-url',
      core(),
      '--core-ref',
      'main',
    ])
    expect(out).toContain('linker = "hoisted"')
    expect(fs.existsSync(path.join(project, 'bunfig.toml'))).toBe(false)
  })
})
