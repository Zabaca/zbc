import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  commit,
  makeRepo,
  read,
  removeRepos,
  sh,
  TEMPLATES,
  tmpdir,
  write,
} from './update-fixtures'

/**
 * A project straight out of the published `zbc init` has to load and typecheck.
 * The CLI here is the packed one, since a pack can leave a template out, and
 * the installs are real, since the layout one leaves behind is under test. They
 * need the network or a warm cache.
 */

const TIMEOUT = 240_000
const CLI_DIR = path.resolve(import.meta.dir, '../..')

/**
 * What the installs may resolve, so that a release elsewhere cannot turn these
 * red. Each satisfies the range the templates declare. Bun is not pinned: a new
 * one that lays an install out differently is what these are here to catch.
 */
const PINNED: Record<string, string> = {
  '@babel/parser': '7.29.2',
  '@tursodatabase/api': '2.0.0',
  '@types/bun': '1.3.14',
  '@types/node': '25.6.0',
  citty: '0.1.6',
  'sops-age': '4.0.2',
  typescript: '7.0.2',
  yaml: '2.8.3',
  zod: '3.25.76',
}

let packed: string
let tarball: string
let cli: string

beforeAll(() => {
  packed = fs.mkdtempSync(path.join(os.tmpdir(), 'packed-'))
  sh(CLI_DIR, `bun pm pack --destination ${JSON.stringify(packed)}`)
  tarball = path.join(packed, fs.readdirSync(packed).find((file) => file.endsWith('.tgz'))!)
  write(
    packed,
    'package.json',
    JSON.stringify({ dependencies: { '@zabaca/zbc': tarball }, overrides: PINNED }),
  )
  sh(packed, 'bun install')
  cli = path.join(packed, 'node_modules/@zabaca/zbc/bin/zbc.js')
}, TIMEOUT)

afterAll(() => fs.rmSync(packed, { recursive: true, force: true }))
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
  const res = spawnSync('bun', [cli, ...args], { cwd, encoding: 'utf8' })
  const out = `${res.stdout}\n${res.stderr}`
  expect(res.status, out).toBe(0)
  return out
}

/** The project installs what the test packed, and the pinned versions. */
function pin(project: string): void {
  const manifest = JSON.parse(read(project, 'package.json'))
  manifest.overrides = { ...PINNED, '@zabaca/zbc': tarball }
  write(project, 'package.json', `${JSON.stringify(manifest, null, 2)}\n`)
}

/**
 * Add one module with nothing beyond the engine's own dependency and one with a
 * dependency of its own, give each environment an instance, load them all and
 * typecheck.
 */
function loadsEveryEnvironment(project: string, modules: string): void {
  pin(project)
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
  const tsc = spawnSync('bunx', ['tsc', '--noEmit'], {
    cwd: path.join(project, 'packages/infra'),
    encoding: 'utf8',
  })
  expect(tsc.status, tsc.stdout).toBe(0)
}

const COPIED = '../../modules'
const VENDORED = '../../../../vendor/zbc/modules'

const subtree = () => ['--subtree', '--core-url', core(), '--core-ref', 'main']

test('every pinned version is one the templates would accept', () => {
  const declared = [
    path.join(CLI_DIR, 'package.json'),
    path.join(TEMPLATES, 'package.json'),
    path.join(TEMPLATES, 'modules/turso/registry.json'),
  ].flatMap((file) => Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')).dependencies ?? {}))
  const refused = declared.filter(
    ([name, range]) => !PINNED[name] || !Bun.semver.satisfies(PINNED[name], String(range)),
  )
  expect(refused).toEqual([])
})

test('the pack holds every template file git does', () => {
  const inPack = new Set(sh(packed, `tar -tzf ${JSON.stringify(tarball)}`).split('\n'))
  const tracked = sh(CLI_DIR, 'git ls-files templates')
    .split('\n')
    .filter(Boolean)
    // Left out on purpose: tests, and the space, which `zbc add` pulls from its own repository.
    .filter((file) => !file.endsWith('.test.ts') && !file.startsWith('templates/apps/space/'))
  expect(tracked.length).toBeGreaterThan(100)
  expect(tracked.filter((file) => !inPack.has(`package/${file}`))).toEqual([])
})

describe('a fresh zbc init loads and typechecks', () => {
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
      ok(project, ['init', 'testproj', '--no-sops', ...subtree()])
      loadsEveryEnvironment(project, VENDORED)
    },
    TIMEOUT,
  )

  test('a subtree in an existing workspace is told what its install needs', () => {
    const project = makeRepo('subtree-host-')
    write(project, 'package.json', '{ "name": "host", "workspaces": ["packages/*"] }\n')
    commit(project, 'host')
    const out = ok(project, ['init', 'testproj', '--no-sops', ...subtree()])
    expect(out).toContain('linker = "hoisted"')
    expect(fs.existsSync(path.join(project, 'bunfig.toml'))).toBe(false)
  })
})
