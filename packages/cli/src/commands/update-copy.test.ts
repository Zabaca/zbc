import { afterEach, describe, expect, test } from 'bun:test'
import { execSync, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { reformatted, removeRepos } from './update-fixtures'
import { ADDED_IN, configKeys } from '../utils/superseded-config'

/**
 * `zbc update` in a copy-mode project: the CLI already carries the templates,
 * so refreshing them in place is the update path copy-mode consumers never had
 * (varnick's subtree add failed, and nothing else could bring engine fixes in).
 */

const CLI = path.resolve(import.meta.dir, '../index.ts')
const TEMPLATES = path.resolve(import.meta.dir, '../../templates/infra')

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true })
  removeRepos()
})

function sh(cwd: string, cmd: string): string {
  return execSync(cmd, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function tmpdir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  roots.push(dir)
  return dir
}

function zbc(cwd: string, args: string[]): { status: number; out: string } {
  const res = spawnSync('bun', [CLI, ...args], { cwd, encoding: 'utf8' })
  return { status: res.status ?? -1, out: `${res.stdout}\n${res.stderr}` }
}

/**
 * Our file as a consumer's formatter leaves it: not one edit, and not our bytes.
 * It stands in for a stale copy, since an older revision's text is not something
 * a test can ask a shallow checkout for.
 */
const unlikeOurs = (templateFile: string) =>
  reformatted(fs.readFileSync(path.join(TEMPLATES, templateFile), 'utf8'))

function addModule(consumer: string, name: string, files: Record<string, string>): string {
  const dir = path.join(consumer, 'packages/infra/modules', name)
  fs.mkdirSync(dir, { recursive: true })
  for (const [file, content] of Object.entries(files))
    fs.writeFileSync(path.join(dir, file), content)
  return dir
}

/** A copy-mode consumer scaffolded by the real CLI. */
function initCopy(): string {
  const consumer = tmpdir('consumer-')
  sh(consumer, 'git init -q -b main')
  sh(consumer, 'git config user.email t@t && git config user.name t')
  expect(zbc(consumer, ['init', 'testproj']).status).toBe(0)
  return consumer
}

describe('zbc update in copy mode', () => {
  test('refreshes the copied engine and the built-in modules already present', () => {
    const consumer = initCopy()
    const enginePath = path.join(consumer, 'packages/infra/src/define-module.ts')
    fs.writeFileSync(enginePath, unlikeOurs('src/define-module.ts'))
    const tursoPath = path.join(consumer, 'packages/infra/modules/turso/index.ts')
    fs.mkdirSync(path.dirname(tursoPath), { recursive: true })
    fs.writeFileSync(tursoPath, unlikeOurs('modules/turso/index.ts'))
    // A consumer-owned module the CLI knows nothing about.
    const minePath = path.join(consumer, 'packages/infra/modules/mine/index.ts')
    fs.mkdirSync(path.dirname(minePath), { recursive: true })
    fs.writeFileSync(minePath, 'export const mine = 1\n')
    sh(consumer, 'git add -A && git commit -qm scaffold')

    const res = zbc(consumer, ['update'])
    expect(res.status).toBe(0)

    expect(fs.readFileSync(enginePath, 'utf8')).toBe(
      fs.readFileSync(path.join(TEMPLATES, 'src/define-module.ts'), 'utf8'),
    )
    expect(fs.readFileSync(tursoPath, 'utf8')).toBe(
      fs.readFileSync(path.join(TEMPLATES, 'modules/turso/index.ts'), 'utf8'),
    )
    // Consumer-owned code is never touched.
    expect(fs.readFileSync(minePath, 'utf8')).toBe('export const mine = 1\n')
    // A built-in module the project never added is not pulled in.
    expect(fs.existsSync(path.join(consumer, 'packages/infra/modules/r2'))).toBe(false)
  })

  test('records the refreshed vintage so the next apply is quiet', () => {
    const consumer = initCopy()
    fs.writeFileSync(
      path.join(consumer, '.zbc-vendor.json'),
      JSON.stringify({ mode: 'copy', cliVersion: '0.0.1', vendoredAt: '2026-01-01T00:00:00.000Z' }),
    )
    sh(consumer, 'git add -A && git commit -qm scaffold')
    expect(zbc(consumer, ['update']).status).toBe(0)
    const stamp = JSON.parse(
      fs.readFileSync(path.join(consumer, '.zbc-vendor.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(stamp.mode).toBe('copy')
    expect(stamp.cliVersion).not.toBe('0.0.1')
  })

  test('never writes through a symlinked engine dir, and stamps nothing there', () => {
    const consumer = initCopy()
    const srcDir = path.join(consumer, 'packages/infra/src')
    const real = tmpdir('linked-src-')
    fs.writeFileSync(path.join(real, 'define-module.ts'), '// linked\n')
    fs.rmSync(srcDir, { recursive: true, force: true })
    fs.rmSync(path.join(consumer, '.zbc-vendor.json'))
    fs.symlinkSync(real, srcDir)
    sh(consumer, 'git add -A && git commit -qm scaffold')

    const res = zbc(consumer, ['update'])
    expect(res.status).toBe(0)
    expect(res.out).toMatch(/symlink/i)
    expect(fs.readFileSync(path.join(real, 'define-module.ts'), 'utf8')).toBe('// linked\n')
    // A repo that develops zbc in place has no vendored vintage to record.
    expect(fs.existsSync(path.join(consumer, '.zbc-vendor.json'))).toBe(false)
  })
})

describe('zbc update refuses to lose work', () => {
  test('a dirty tree stops the refresh before it overwrites anything', () => {
    const consumer = initCopy()
    sh(consumer, 'git add -A && git commit -qm scaffold')
    const enginePath = path.join(consumer, 'packages/infra/src/define-module.ts')
    fs.writeFileSync(enginePath, '// uncommitted local engine edit\n')

    const res = zbc(consumer, ['update'])
    expect(res.status).not.toBe(0)
    expect(res.out).toMatch(/uncommitted/i)
    expect(fs.readFileSync(enginePath, 'utf8')).toBe('// uncommitted local engine edit\n')
  })

  test('a broken subtree prefix is repaired, not relabelled as copy mode', () => {
    const consumer = initCopy()
    fs.writeFileSync(
      path.join(consumer, '.zbc-vendor.json'),
      JSON.stringify({
        mode: 'subtree',
        cliVersion: '0.15.0',
        coreRef: 'zbc-core-v0.15.0',
        vendoredAt: '2026-01-01T00:00:00.000Z',
      }),
    )
    sh(consumer, 'git add -A && git commit -qm scaffold')

    const res = zbc(consumer, ['update'])
    expect(res.status).not.toBe(0)
    expect(res.out).toContain('vendor/zbc')
    // The record of what this project actually is survives.
    const stamp = JSON.parse(
      fs.readFileSync(path.join(consumer, '.zbc-vendor.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(stamp.mode).toBe('subtree')
  })
})

describe('zbc update leaves no mixed vintage behind', () => {
  test('drops engine files this CLI no longer ships, and names deps to install', () => {
    const consumer = initCopy()
    // Our own file under a name this CLI no longer ships it at: a rename upstream.
    const strayPath = path.join(consumer, 'packages/infra/src/removed-upstream.ts')
    fs.copyFileSync(path.join(TEMPLATES, 'src/define-module.ts'), strayPath)
    const tursoDir = path.join(consumer, 'packages/infra/modules/turso')
    fs.mkdirSync(tursoDir, { recursive: true })
    fs.copyFileSync(path.join(TEMPLATES, 'modules/turso/index.ts'), path.join(tursoDir, 'index.ts'))
    fs.copyFileSync(
      path.join(TEMPLATES, 'modules/turso/registry.json'),
      path.join(tursoDir, 'registry.json'),
    )
    sh(consumer, 'git add -A && git commit -qm scaffold')

    const res = zbc(consumer, ['update'])
    expect(res.status).toBe(0)
    expect(fs.existsSync(strayPath)).toBe(false)
    // turso declares @tursodatabase/api; the project has never installed it.
    expect(res.out).toContain('@tursodatabase/api')
  })
})

describe('zbc update leaves what the consumer wrote', () => {
  test('a module under a built-in name that matches no version of ours is kept and named', () => {
    const consumer = initCopy()
    const own = addModule(consumer, 'd1', {
      'index.ts': 'export const d1Module = { name: "d1", mine: true }\n',
    })
    const edited = addModule(consumer, 'r2', {
      'index.ts': `${fs.readFileSync(path.join(TEMPLATES, 'modules/r2/index.ts'), 'utf8')}\nexport const lifecycle = 1\n`,
    })
    const stale = addModule(consumer, 'turso', {
      'index.ts': unlikeOurs('modules/turso/index.ts'),
    })
    sh(consumer, 'git add -A && git commit -qm scaffold')

    const res = zbc(consumer, ['update'])
    expect(res.status).toBe(0)
    expect(fs.readFileSync(path.join(own, 'index.ts'), 'utf8')).toContain('mine: true')
    expect(fs.existsSync(path.join(own, 'registry.json'))).toBe(false)
    expect(fs.readFileSync(path.join(edited, 'index.ts'), 'utf8')).toContain('lifecycle = 1')
    expect(res.out).toMatch(/keep packages\/infra\/modules\/d1/)
    expect(res.out).toMatch(/keep packages\/infra\/modules\/r2/)
    expect(res.out).toContain('--overwrite-edits')
    // The one that is only an old copy of ours is still refreshed.
    expect(fs.readFileSync(path.join(stale, 'index.ts'), 'utf8')).toBe(
      fs.readFileSync(path.join(TEMPLATES, 'modules/turso/index.ts'), 'utf8'),
    )
  })

  test('--overwrite-edits takes ours over an edited module', () => {
    const consumer = initCopy()
    const edited = addModule(consumer, 'r2', { 'index.ts': 'export const myR2 = 1\n' })
    sh(consumer, 'git add -A && git commit -qm scaffold')

    expect(zbc(consumer, ['update', '--overwrite-edits']).status).toBe(0)
    expect(fs.readFileSync(path.join(edited, 'index.ts'), 'utf8')).toBe(
      fs.readFileSync(path.join(TEMPLATES, 'modules/r2/index.ts'), 'utf8'),
    )
  })

  test('--overwrite-module takes ours for the module named and keeps the others', () => {
    const consumer = initCopy()
    const taken = addModule(consumer, 'r2', { 'index.ts': 'export const myR2 = 1\n' })
    const kept = addModule(consumer, 'd1', { 'index.ts': 'export const myD1 = 1\n' })
    sh(consumer, 'git add -A && git commit -qm scaffold')

    const res = zbc(consumer, ['update', '--overwrite-module', 'r2'])
    expect(res.status).toBe(0)
    expect(fs.readFileSync(path.join(taken, 'index.ts'), 'utf8')).toBe(
      fs.readFileSync(path.join(TEMPLATES, 'modules/r2/index.ts'), 'utf8'),
    )
    expect(fs.readFileSync(path.join(kept, 'index.ts'), 'utf8')).toContain('myD1')
    expect(res.out).toMatch(/keep packages\/infra\/modules\/d1/)
    expect(res.out).not.toMatch(/keep packages\/infra\/modules\/r2/)
  })

  test('--overwrite-module refuses a name that is no module of the project', () => {
    const consumer = initCopy()
    sh(consumer, 'git add -A && git commit -qm scaffold --allow-empty')
    const res = zbc(consumer, ['update', '--overwrite-module', 'nope'])
    expect(res.status).not.toBe(0)
    expect(res.out).toContain('packages/infra/modules/nope does not exist')
  })

  test('an edited engine file stops the update before anything is written', () => {
    const consumer = initCopy()
    const enginePath = path.join(consumer, 'packages/infra/src/define-module.ts')
    fs.writeFileSync(enginePath, 'export const myEngine = 1\n')
    const stale = addModule(consumer, 'turso', {
      'index.ts': unlikeOurs('modules/turso/index.ts'),
    })
    sh(consumer, 'git add -A && git commit -qm scaffold')

    const res = zbc(consumer, ['update'])
    expect(res.status).not.toBe(0)
    expect(res.out).toContain('packages/infra/src/define-module.ts')
    expect(res.out).toContain('--overwrite-engine-edits')
    expect(fs.readFileSync(enginePath, 'utf8')).toBe('export const myEngine = 1\n')
    expect(sh(consumer, 'git status --porcelain')).toBe('')
    expect(fs.readFileSync(path.join(stale, 'index.ts'), 'utf8')).not.toBe(
      fs.readFileSync(path.join(TEMPLATES, 'modules/turso/index.ts'), 'utf8'),
    )

    expect(zbc(consumer, ['update', '--overwrite-engine-edits']).status).toBe(0)
    expect(fs.readFileSync(enginePath, 'utf8')).toBe(
      fs.readFileSync(path.join(TEMPLATES, 'src/define-module.ts'), 'utf8'),
    )
  })

  test('--overwrite-engine-edits replaces the engine and still keeps an edited module', () => {
    const consumer = initCopy()
    fs.writeFileSync(
      path.join(consumer, 'packages/infra/src/define-module.ts'),
      'export const mine = 1\n',
    )
    const edited = addModule(consumer, 'r2', { 'index.ts': 'export const myR2 = 1\n' })
    sh(consumer, 'git add -A && git commit -qm scaffold')

    const res = zbc(consumer, ['update', '--overwrite-engine-edits'])
    expect(res.status).toBe(0)
    expect(fs.readFileSync(path.join(edited, 'index.ts'), 'utf8')).toBe('export const myR2 = 1\n')
    expect(res.out).toMatch(/keep packages\/infra\/modules\/r2/)
  })

  test('a copy a formatter rewrote is still ours, and a reworded comment in it is not', () => {
    const consumer = initCopy()
    const file = 'packages/infra/src/define-module.ts'
    const ours = fs.readFileSync(path.join(TEMPLATES, 'src/define-module.ts'), 'utf8')
    const theirs = unlikeOurs('src/define-module.ts').replace('/**', '/** Ours differs.')
    fs.writeFileSync(path.join(consumer, file), theirs)
    sh(consumer, 'git add -A && git commit -qm scaffold')

    const stopped = zbc(consumer, ['update'])

    expect(stopped.status).not.toBe(0)
    expect(stopped.out).toContain(file)
    expect(fs.readFileSync(path.join(consumer, file), 'utf8')).toBe(theirs)

    fs.writeFileSync(path.join(consumer, file), unlikeOurs('src/define-module.ts'))
    sh(consumer, 'git add -A && git commit -qm formatted')
    expect(zbc(consumer, ['update']).status).toBe(0)
    expect(fs.readFileSync(path.join(consumer, file), 'utf8')).toBe(ours)
  })

  // A pattern for comments takes a `/*` inside this module's strings for the
  // start of one, and hid a hundred lines of its code from the comparison.
  const shrink = (vm: string) => {
    const at = 'if (key.startsWith(CREATE_ONLY_PREFIX)) continue'
    expect(vm).toContain(at)
    return vm.replace(at, `${at}\n    if (key === 'limits.memory') continue // never shrink`)
  }
  const VM = 'packages/infra/modules/vm'
  const vm = () => ({
    'index.ts': fs.readFileSync(path.join(TEMPLATES, 'modules/vm/index.ts'), 'utf8'),
  })
  const kept = (consumer: string, content: string) => {
    const res = zbc(consumer, ['update'])
    expect(res.status).toBe(0)
    expect(res.out).toMatch(/keep packages\/infra\/modules\/vm \(index\.ts/)
    expect(fs.readFileSync(path.join(consumer, VM, 'index.ts'), 'utf8')).toBe(content)
  }

  test('an edit made in the commit that added a module is kept', () => {
    const consumer = initCopy()
    const mine = shrink(vm()['index.ts'])
    addModule(consumer, 'vm', { 'index.ts': mine })
    sh(consumer, 'git add -A && git commit -qm "add vm, ours"')

    kept(consumer, mine)
  })

  test('an edit made while merging is kept', () => {
    const consumer = initCopy()
    addModule(consumer, 'vm', vm())
    sh(consumer, 'git add -A && git commit -qm "add vm"')
    sh(consumer, 'git checkout -qb side && git commit -q --allow-empty -m side')
    sh(consumer, 'git checkout -q main && git merge -q --no-ff --no-commit side')
    const mine = shrink(vm()['index.ts'])
    fs.writeFileSync(path.join(consumer, VM, 'index.ts'), mine)
    sh(consumer, 'git add -A && git commit -qm merge')

    kept(consumer, mine)
  })

  test('a comment saying why a module differs is kept', () => {
    const consumer = initCopy()
    const mine = `// Why we differ: ours is pinned.\n${vm()['index.ts']}`
    addModule(consumer, 'vm', { 'index.ts': mine })
    sh(consumer, 'git add -A && git commit -qm "add vm"')

    kept(consumer, mine)
  })

  test("a file of the consumer's own beside ours is never deleted, with or without the flag", () => {
    const consumer = initCopy()
    const inSrc = path.join(consumer, 'packages/infra/src/space-production.ts')
    fs.writeFileSync(inSrc, 'export const mine = 1\n')
    const mod = addModule(consumer, 'turso', {
      'index.ts': unlikeOurs('modules/turso/index.ts'),
      'helper.ts': 'export const helper = 1\n',
    })
    sh(consumer, 'git add -A && git commit -qm scaffold')

    const res = zbc(consumer, ['update'])
    expect(res.status).toBe(0)
    expect(fs.readFileSync(inSrc, 'utf8')).toBe('export const mine = 1\n')
    expect(fs.existsSync(path.join(mod, 'helper.ts'))).toBe(true)
    expect(res.out).toMatch(/yours.*packages\/infra\/src\/space-production\.ts/)

    sh(consumer, 'git add -A && git commit -qm updated')
    expect(zbc(consumer, ['update', '--overwrite-edits']).status).toBe(0)
    expect(fs.existsSync(inSrc)).toBe(true)
    expect(fs.existsSync(path.join(mod, 'helper.ts'))).toBe(true)
  })

  test('a refreshed module that imports a library the project lacks gets it, and its own imports', () => {
    const consumer = initCopy()
    addModule(consumer, 'd1', { 'index.ts': unlikeOurs('modules/d1/index.ts') })
    sh(consumer, 'git add -A && git commit -qm scaffold')

    const res = zbc(consumer, ['update'])
    expect(res.status).toBe(0)
    for (const file of ['index.ts', 'registry.json']) {
      expect(
        fs.readFileSync(path.join(consumer, 'packages/infra/modules/cloudflare-api', file), 'utf8'),
      ).toBe(fs.readFileSync(path.join(TEMPLATES, 'modules/cloudflare-api', file), 'utf8'))
    }
    expect(res.out).toContain('packages/infra/modules/cloudflare-api/ is new')
  })
})

/** An engine `config.ts` with these members in its type and this body. */
const config = (members: string, body = 'return config') =>
  `interface ZbcConfig {\n  project: string\n  environments: string[]\n${members}}\n\nexport function defineConfig(config: ZbcConfig): ZbcConfig {\n  ${body}\n}\n`

describe('zbc update on an engine the project typed a key into', () => {
  const CONFIG = 'packages/infra/src/config.ts'

  /** A project that vendored its engine from `release`, a stamp or none, and now holds `content`. */
  function withConfig(content: string, release: string | null = '0.30.2'): string {
    const consumer = initCopy()
    fs.writeFileSync(path.join(consumer, CONFIG), content)
    const stamp = path.join(consumer, '.zbc-vendor.json')
    if (release === null) fs.rmSync(stamp)
    else {
      fs.writeFileSync(stamp, JSON.stringify({ mode: 'copy', cliVersion: release, vendoredAt: '' }))
    }
    sh(consumer, 'git add -A && git commit -qm scaffold')
    return consumer
  }

  test('replaces it when the new type already declares every key typed', () => {
    const consumer = withConfig(config('  keyBroker?: { url: string; rootToken?: string }\n'))
    const res = zbc(consumer, ['update'])
    expect(res.status).toBe(0)
    expect(fs.readFileSync(path.join(consumer, CONFIG), 'utf8')).toBe(
      fs.readFileSync(path.join(TEMPLATES, 'src/config.ts'), 'utf8'),
    )
    expect(res.out).toContain(`replaced ${CONFIG}`)
  })

  test('says the comments that went with the keys', () => {
    const consumer = withConfig(
      config('  // Ours: the account is shared.\n  keyBroker?: { url: string }\n'),
    )
    const res = zbc(consumer, ['update'])
    expect(res.status).toBe(0)
    expect(res.out).toContain('"Ours: the account is shared."')
  })

  const ourType = () => fs.readFileSync(path.join(TEMPLATES, 'src/config.ts'), 'utf8')
  const rootToken = '  keyBroker?: { url: string; rootToken?: string }\n'

  test('a key typed after the release that had the rest is replaced, our comments kept', () => {
    const before = ourType().replace(
      /\n\s*\/\*\*(?:(?!\*\/)[\s\S])*\*\/\n\s*rootToken\?: string/,
      '',
    )
    const typed = before.replace(
      '    audience?: string\n',
      '    audience?: string\n    rootToken?: string\n',
    )
    expect(typed).not.toBe(before)
    const res = zbc(withConfig(typed, '0.31.0'), ['update'])
    expect(res.status).toBe(0)
    expect(res.out).toContain(`replaced ${CONFIG}`)
  })

  for (const [name, content, release] of [
    [
      'a comment on a key that was there, beside a key typed',
      config(rootToken).replace('  project: string', '  // Ours: never rename.\n  project: string'),
      '0.30.2',
    ],
    [
      'the same comment at the end of its line',
      config(rootToken).replace('  project: string', '  project: string // Ours: never rename.'),
      '0.30.2',
    ],
    [
      'only our comment on a key reworded, with no key typed',
      ourType().replace('Where it answers', 'Where ours answers'),
      '0.33.0',
    ],
    [
      'our comment moved to another key',
      config(`  // Where it answers, e.g. \`https://keys.example.com\`.\n${rootToken}`).replace(
        '  project: string',
        '  /** Default: the origin. */\n  project: string',
      ),
      '0.30.2',
    ],
    ['keys the release it vendored already had', config(rootToken), '0.33.0'],
    ['no record of the release it vendored', config(rootToken), null],
  ] as const) {
    test(`stops for ${name}`, () => {
      const consumer = withConfig(content, release)
      const res = zbc(consumer, ['update'])
      expect(res.status).not.toBe(0)
      expect(res.out).toContain(CONFIG)
      expect(fs.readFileSync(path.join(consumer, CONFIG), 'utf8')).toBe(content)
    })
  }

  /** The message of an update that stopped, the file left as it was. */
  function stopped(content: string, release: string | null): string {
    const consumer = withConfig(content, release)
    const res = zbc(consumer, ['update'])
    expect(res.status).not.toBe(0)
    expect(fs.readFileSync(path.join(consumer, CONFIG), 'utf8')).toBe(content)
    return res.out
  }

  test('stops for a key deleted, which would come back, though another was typed', () => {
    // 0.31.0 had `audience` and not `rootToken`.
    const out = stopped(config('  keyBroker?: { url: string; rootToken?: string }\n'), '0.31.0')
    expect(out).toContain('`keyBroker.audience` is not in it')
  })

  test('names the line that stops it', () => {
    expect(stopped(config('  region: string\n'), '0.30.2')).toContain(
      "line 4: `region` is not a key of zbc's type",
    )
    expect(stopped(config('  keyBroker?: {\n    url: number\n  }\n'), '0.30.2')).toContain(
      'line 5: `keyBroker.url` is typed another way',
    )
    expect(stopped(config('', "return { ...config, project: 'x' }"), '0.30.2')).toContain(
      'line 7 is not as zbc writes it',
    )
    expect(
      stopped(
        config(`  // Ours: never rename.\n  keyBroker?: { url: string }\n`).replace(
          '  project: string',
          '  project: string // Ours.',
        ),
        '0.30.2',
      ),
    ).toContain("line 2 is a comment zbc's file does not have")
  })

  test('says a missing stamp is the cause only where it is', () => {
    const missing = '.zbc-vendor.json is missing'
    expect(stopped(config(rootToken), null)).toContain(missing)
    expect(stopped(config('  region: string\n'), null)).not.toContain(missing)
    expect(stopped(config(rootToken), '0.33.0')).not.toContain(missing)
  })

  test('every key added to the type says which release added it', () => {
    expect(configKeys(ourType()).toSorted()).toEqual(
      ['project', 'environments', ...Object.keys(ADDED_IN)].toSorted(),
    )
  })

  for (const [name, content] of [
    [
      'a comment written on a key that was there, with no key typed',
      config('').replace('  project: string', '  // Ours: never rename.\n  project: string'),
    ],
    [
      'a comment added to our own version of the type',
      fs
        .readFileSync(path.join(TEMPLATES, 'src/config.ts'), 'utf8')
        .replace('  project: string', '  // Ours: never rename.\n  project: string'),
    ],
    ['a key ours does not have', config('  region: string\n')],
    ['another type for a key of ours', config('  keyBroker?: { url: number }\n')],
    ['code of its own', config('', "return { ...config, project: 'x' }")],
  ] as const) {
    test(`stops for ${name}`, () => {
      const consumer = withConfig(content)
      const res = zbc(consumer, ['update'])
      expect(res.status).not.toBe(0)
      expect(fs.readFileSync(path.join(consumer, CONFIG), 'utf8')).toBe(content)
    })
  }
})

test('a module file the project deleted is said to have come back', () => {
  const consumer = initCopy()
  addModule(consumer, 'd1', {
    'index.ts': fs.readFileSync(path.join(TEMPLATES, 'modules/d1/index.ts'), 'utf8'),
    'registry.json': fs.readFileSync(path.join(TEMPLATES, 'modules/d1/registry.json'), 'utf8'),
  })
  sh(consumer, 'git add -A && git commit -qm scaffold')
  sh(consumer, 'git rm -q packages/infra/modules/d1/index.ts && git commit -qm "drop it"')

  const res = zbc(consumer, ['update'])

  expect(res.status).toBe(0)
  expect(res.out).toContain(
    'packages/infra/modules/d1/index.ts: deleted here since it was vendored, and back',
  )
})

describe('zbc add against a copied engine that is behind', () => {
  test('refuses before writing anything, naming what the engine lacks and the command', () => {
    const consumer = initCopy()
    const context = path.join(consumer, 'packages/infra/src/context.ts')
    fs.writeFileSync(context, 'export function resolveSecret() {}\n')
    sh(consumer, 'git add -A && git commit -qm scaffold')

    const res = zbc(consumer, ['add', 'cloudflare-access', '--no-prompt'])

    expect(res.status).not.toBe(0)
    expect(res.out).toContain('assertCanStore from src/context.ts (needed by cloudflare-access)')
    expect(res.out).toContain('zbc update')
    expect(sh(consumer, 'git status --porcelain')).toBe('')
  })
})

describe('what zbc update says to read and to check', () => {
  test('lists the behaviour changes after the version the project was on', () => {
    const consumer = initCopy()
    fs.writeFileSync(
      path.join(consumer, '.zbc-vendor.json'),
      JSON.stringify({ mode: 'copy', cliVersion: '0.29.0', vendoredAt: '' }),
    )
    sh(consumer, 'git add -A && git commit -qm scaffold')

    const res = zbc(consumer, ['update'])

    expect(res.out).toContain('behaviour changes since 0.29.0')
    expect(res.out).toMatch(/^ {2}0\.30\.0$/m)
    expect(res.out).not.toMatch(/^ {2}0\.29\.0$/m)
    expect(res.out).toContain('now fails the apply.')
  })

  test('names an instance the refreshed code cannot load', () => {
    const consumer = initCopy()
    fs.writeFileSync(
      path.join(consumer, 'zbc.config.ts'),
      "export default { project: 'testproj', environments: ['production'] }\n",
    )
    fs.writeFileSync(
      path.join(consumer, 'packages/infra/environments/production/broken.ts'),
      "import '../../modules/gone'\n",
    )
    fs.mkdirSync(path.join(consumer, 'node_modules'))
    sh(consumer, 'git add -A && git commit -qm scaffold')

    const res = zbc(consumer, ['update'])

    expect(res.status).toBe(0)
    expect(res.out).toContain('zbc list production --check fails;')
    expect(res.out).toContain('modules/gone')
  })
})
