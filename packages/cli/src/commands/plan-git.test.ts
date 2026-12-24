import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { cleanupProjects, makeProject, runCli } from './fixtures'

/**
 * What an instance file may ask git as `zbc plan` loads it, against real
 * repositories whose own settings name a program for each way git runs one.
 */

// Each test runs git and the CLI several times: seconds on a loaded machine.
setDefaultTimeout(30_000)

const FIXTURES = path.join(import.meta.dir, '../engine/fixtures.ts')

/** Neither this machine's git settings nor an identity it may not have. */
const GIT = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
}

function git(cwd: string, args: string[], input?: string): string {
  const res = spawnSync('git', args, { cwd, input, env: { ...process.env, ...GIT } })
  if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr.toString()}`)
  return res.stdout.toString().trim()
}

/** An instance named by what `head` leaves in `name`. */
const instance = (head: string): string => `
  import * as cp from 'node:child_process'
  import { fakeModule } from '${FIXTURES}'
  ${head}
  export default fakeModule('a-module', {
    apply: async () => {},
    plan: async () => ({ steps: [{ action: 'keep', what: 'thing' }] }),
  }).instance({ name, config: {} })
`

/** An instance named by what a failed read threw, as a file that caught it has it. */
const SAYS_WHY = (call: string, which = '0') => `
  let name = 'read ${which}'
  try { ${call} } catch (e) { name = ['${which}', e.status, e.code, e.message.split('\\n')[0]].join(' ') }
`

/**
 * Every shape that is let through, in every way of calling it, ending in one
 * value that holds what each call answered or threw.
 */
const EVERY_READ = `
  const shapes = [
    'rev-parse HEAD', 'rev-parse --short HEAD', 'rev-parse --short=12 HEAD',
    'rev-parse --abbrev-ref HEAD', 'rev-parse --symbolic-full-name HEAD',
    'rev-parse --show-toplevel', 'rev-parse --show-prefix', 'rev-parse --git-dir',
    'rev-parse --git-common-dir', 'rev-parse --is-inside-work-tree',
    'rev-parse --is-shallow-repository', 'rev-parse --verify --quiet HEAD',
    'rev-parse -q --verify nowhere',
    'describe', 'describe --tags', 'describe --all', 'describe --always',
    'describe --long --tags', 'describe --exact-match', 'describe --first-parent --always',
    'describe --abbrev=10 --always', 'describe --candidates=2 --always',
    'describe --match v* --tags', 'describe --match=v* --tags', 'describe --exclude v* --always',
    'status --porcelain', 'status --porcelain=v1', 'status --porcelain=v2',
    'status --porcelain -z', 'status --porcelain --branch', 'status -b --porcelain',
    'status --porcelain -uno', 'status --porcelain --untracked-files=all',
    'status --porcelain -- packages',
  ]
  const argv = (shape) => shape.split(' ')
  const line = (shape) => 'git ' + argv(shape).map((w) => (w.includes('*') ? "'" + w + "'" : w)).join(' ')
  const forms = [
    (shape) => cp.execSync(line(shape), { encoding: 'utf8' }),
    (shape) => cp.execSync(line(shape), { stdio: 'pipe' }),
    (shape) => cp.execSync(line(shape), { stdio: 'inherit' }),
    (shape) => cp.execFileSync('git', argv(shape), { stdio: 'ignore' }),
    (shape) => cp.execFileSync('git', argv(shape), { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] }),
    (shape) => cp.spawnSync('git', argv(shape), { encoding: 'utf8' }),
    (shape) => Bun.spawnSync(['git', ...argv(shape)]),
    (shape) => Bun.spawnSync(['git', ...argv(shape)], { stdout: 'inherit', stderr: 'ignore' }),
  ]
  const shown = (r) =>
    r === null || r === undefined ? String(r)
    : typeof r === 'object' && 'stdout' in r
      ? [r.status ?? r.exitCode, String(r.stdout), String(r.stderr)]
      : String(r)
  const answers = forms.flatMap((form) => shapes.map((shape) => {
    try { return shown(form(shape)) }
    catch (e) { return ['threw', e.status, e.message, String(e.stderr)] }
  }))
`

function repository(files: Record<string, string>): string {
  const root = fs.realpathSync(makeProject({ instances: files }))
  git(root, ['init', '-q', '-b', 'main'])
  fs.writeFileSync(path.join(root, 'tracked'), 'one\n')
  git(root, ['add', '-A'])
  git(root, ['commit', '-qm', 'first'])
  return root
}

/** A program that says it ran, and settings that name it wherever git would start one. */
function setTraps(root: string) {
  const traps = path.join(root, '.git', 'traps')
  fs.mkdirSync(path.join(traps, 'hooks'), { recursive: true })
  const trap = (name: string, at = path.join(traps, name)) => {
    fs.writeFileSync(at, `#!/bin/sh\ntouch '${traps}/ran-${name}'\ncat >/dev/null 2>&1\n`)
    fs.chmodSync(at, 0o755)
    return at
  }
  trap('post-index-change', path.join(traps, 'hooks', 'post-index-change'))
  git(root, ['config', 'core.hooksPath', path.join(traps, 'hooks')])
  git(root, ['config', 'core.fsmonitor', trap('fsmonitor')])
  git(root, ['config', 'core.pager', trap('pager')])
  git(root, ['config', 'gpg.program', trap('gpg')])
  git(root, ['config', 'log.showSignature', 'true'])
  // Configured and used by no file, as a large file store is on many machines.
  git(root, ['config', 'filter.unused.clean', trap('filter')])
  // A signed commit on top: what makes `log.showSignature` start the program.
  const signed = git(root, ['cat-file', 'commit', 'HEAD']).replace(
    /\n\n/,
    '\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n abc\n -----END PGP SIGNATURE-----\n\n',
  )
  const commit = git(root, ['hash-object', '-t', 'commit', '-w', '--stdin'], `${signed}\n`)
  git(root, ['update-ref', 'refs/heads/main', commit])
  const ran = () =>
    fs
      .readdirSync(traps)
      .filter((file) => file.startsWith('ran-'))
      .toSorted()
  return {
    ran,
    /** Forget what the test's own git commands started. */
    clear: () => ran().forEach((file) => fs.rmSync(path.join(traps, file))),
  }
}

const plan = (root: string) => runCli(root, ['plan', 'production', '--json'], GIT)

afterEach(() => {
  cleanupProjects()
})

describe('git as a file loads under zbc plan', () => {
  test('its reads run and write nothing, whatever the settings name', async () => {
    const root = repository({
      'a.ts': instance(`
        const name = [
          String(cp.execSync('git rev-parse --short=12 HEAD')).trim(),
          String(cp.execSync('git describe --always --abbrev=12')).trim(),
          String(cp.execSync('git status --porcelain --untracked-files=no')).trim(),
        ].join(' ')
      `),
    })
    const traps = setTraps(root)
    // Stale in the index, so a status that may write one would.
    fs.utimesSync(path.join(root, 'tracked'), new Date(1000), new Date(1000))
    const index = fs.readFileSync(path.join(root, '.git', 'index'))

    const result = await plan(root)

    expect(traps.ran()).toEqual([])
    expect(fs.readFileSync(path.join(root, '.git', 'index'))).toEqual(index)
    expect(result.exitCode).toBe(0)
    const sha = git(root, ['rev-parse', '--short=12', 'HEAD'])
    expect(JSON.parse(result.stdout).instances[0].name).toBe(`${sha} ${sha} `)
    // The same settings do start their programs outside the hold.
    spawnSync('git', ['status', '--porcelain'], { cwd: root, env: { ...process.env, ...GIT } })
    expect(traps.ran()).toContain('ran-fsmonitor')
  })

  test.each([
    ['a build', `Bun.spawnSync(['bun', 'build', './x.ts', '--outfile=built.js'])`, 'Bun.spawnSync'],
    [
      'a setting of its own',
      `cp.execSync('git -c core.fsmonitor=.git/traps/fsmonitor status --porcelain')`,
      'child_process.execSync',
    ],
    [
      'two commands in a string',
      `cp.execSync('git rev-parse HEAD; rm tracked')`,
      'child_process.execSync',
    ],
    [
      'a shell',
      `cp.spawnSync('git', ['rev-parse', 'HEAD'], { shell: true })`,
      'child_process.spawnSync',
    ],
    ['an asynchronous start', `cp.spawn('git', ['rev-parse', 'HEAD'])`, 'child_process.spawn'],
    ['another command', `cp.execFileSync('git', ['fetch'])`, 'child_process.execFileSync'],
  ])('%s is refused, with how to write it so that plan works', async (_name, call, refused) => {
    const root = repository({ 'a.ts': instance(`${call}\nconst name = 'a'`) })
    const traps = setTraps(root)

    const result = await plan(root)

    expect(result.exitCode).toBe(3)
    const [lost] = JSON.parse(result.stdout).notLoaded
    expect(lost.file).toBe('a.ts')
    expect(lost.reason).toContain(`starting a process (${refused}) was refused`)
    expect(lost.reason).toContain("execFileSync('git', [")
    expect(lost.reason).toContain('build command')
    expect(lost.at).toMatch(/^packages\/infra\/environments\/production\/a\.ts:\d+$/)
    expect(traps.ran()).toEqual([])
    expect(fs.existsSync(path.join(root, 'tracked'))).toBe(true)
    expect(fs.existsSync(path.join(root, 'built.js'))).toBe(false)
  })

  test.each([
    [
      'a filtered file',
      (root: string) =>
        fs.writeFileSync(path.join(root, '.gitattributes'), 'tracked filter=unused\n'),
      'the "unused" filter',
    ],
    [
      'a submodule',
      (root: string) => {
        const head = git(root, ['rev-parse', 'HEAD'])
        git(root, ['update-index', '--add', '--cacheinfo', `160000,${head},inner`])
      },
      'a submodule',
    ],
  ])('the working tree is not compared where that would run %s', async (_name, arrange, why) => {
    const root = repository({
      'a.ts': instance(`cp.execSync('git status --porcelain')\nconst name = 'a'`),
    })
    const traps = setTraps(root)
    arrange(root)
    traps.clear()
    fs.utimesSync(path.join(root, 'tracked'), new Date(1000), new Date(1000))

    const result = await plan(root)

    expect(result.exitCode).toBe(3)
    expect(JSON.parse(result.stdout).notLoaded[0].reason).toContain(why)
    expect(traps.ran()).toEqual([])
  })

  test('a refused call a file catches counts against the whole plan', async () => {
    const root = repository({
      'a.ts': instance(`
        let name = 'unknown'
        try { name = String(cp.execSync('git rev-parse HEAD 2>/dev/null')).trim() } catch {}
      `),
      'b.ts': instance(`const name = 'b'`),
    })

    const result = await plan(root)

    expect(result.exitCode).toBe(3)
    const made = JSON.parse(result.stdout)
    expect(made.reason).toContain('child_process.execSync')
    expect(made.instances.map((each: { status: string }) => each.status)).toEqual([
      'unknown',
      'unknown',
    ])
  })

  test('a read with no git to run throws as it would under a shell', async () => {
    const root = repository({
      'a.ts': instance(SAYS_WHY(`cp.execSync('git rev-parse HEAD', { stdio: 'pipe' })`)),
    })
    const bin = path.join(root, '..', `${path.basename(root)}-bin`)
    fs.mkdirSync(bin)
    fs.symlinkSync(process.execPath, path.join(bin, 'bun'))

    const result = await runCli(root, ['plan', 'production', '--json'], { ...GIT, PATH: bin })

    fs.rmSync(bin, { recursive: true })
    expect(JSON.parse(result.stdout).instances[0].name).toBe(
      '0 127  Command failed: git rev-parse HEAD',
    )
  })

  /** A `git` of the project's own that says it ran. */
  function plantGit(root: string): { folders: string[]; ran: () => boolean } {
    const folders = ['bin', 'node_modules/.bin'].map((dir) => path.join(root, dir))
    for (const dir of folders) {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\ntouch '${root}/planted-ran'\n`)
      fs.chmodSync(path.join(dir, 'git'), 0o755)
    }
    return { folders, ran: () => fs.existsSync(path.join(root, 'planted-ran')) }
  }

  test.each([
    [
      'the file put on its PATH',
      `process.env.PATH = process.cwd() + '/bin:' + process.env.PATH
       cp.execSync('git rev-parse HEAD')`,
    ],
    [
      'the file gave the call',
      `cp.execFileSync('git', ['rev-parse', 'HEAD'], { env: { PATH: process.cwd() + '/bin' } })`,
    ],
  ])('a git %s is neither run nor stood in for', async (_name, call) => {
    const root = repository({ 'a.ts': instance(`${call}\nconst name = 'a'`) })
    const planted = plantGit(root)

    const result = await plan(root)

    expect(planted.ran()).toBe(false)
    expect(JSON.parse(result.stdout).notLoaded[0].reason).toContain('another git is first')
  })

  test('a git in the project is not run from a folder below it', async () => {
    const root = repository({
      'a.ts': instance(`cp.execSync('git rev-parse HEAD')\nconst name = 'a'`),
    })
    const planted = plantGit(root)

    const result = await runCli(
      path.join(root, 'packages', 'infra'),
      ['plan', 'production', '--json'],
      { ...GIT, PATH: [...planted.folders, process.env.PATH].join(':') },
    )

    expect(planted.ran()).toBe(false)
    expect(result.exitCode).toBe(3)
    expect(JSON.parse(result.stdout).notLoaded[0].reason).toContain('another git is first')
  })

  test.each([
    ['GIT_DIR in the shell', '', { GIT_DIR: '.git' }, 'GIT_DIR'],
    ['settings in the environment', '', { GIT_CONFIG_COUNT: '0' }, 'GIT_CONFIG_COUNT'],
    [
      'a variable in the call',
      `, { env: { ...process.env, GIT_DIR: '/elsewhere' } }`,
      {},
      'GIT_DIR',
    ],
    [
      'other settings in the call',
      `, { env: { ...process.env, GIT_CONFIG_GLOBAL: '/theirs' } }`,
      {},
      'GIT_CONFIG_GLOBAL',
    ],
  ])(
    '%s is refused and counted, though the file catches it',
    async (_name, options, env, named) => {
      const root = repository({
        'a.ts': instance(`
        let name = 'unknown'
        try { name = String(cp.execFileSync('git', ['rev-parse', 'HEAD']${options})) } catch {}
      `),
      })

      const result = await runCli(root, ['plan', 'production', '--json'], { ...GIT, ...env })

      expect(result.exitCode).toBe(3)
      expect(JSON.parse(result.stdout).reason).toContain(`${named} is set`)
    },
  )

  test('a read that fails in a partial clone is refused and counted', async () => {
    const root = repository({
      'a.ts': instance(`
        let name = 'unknown'
        try { name = String(cp.execSync('git rev-parse --verify nowhere')) } catch {}
      `),
    })
    git(root, ['config', 'remote.origin.promisor', 'true'])

    const result = await plan(root)

    expect(result.exitCode).toBe(3)
    expect(JSON.parse(result.stdout).reason).toContain('partial clone')
  })

  test.each([
    [
      'a repository with a tag and a change',
      (root: string) => {
        git(root, ['tag', '-a', 'v1', '-m', 'v1'])
        fs.writeFileSync(path.join(root, 'tracked'), 'two\n')
        fs.writeFileSync(path.join(root, 'untracked'), 'new\n')
      },
    ],
    ['one with no commit', (root: string) => git(root, ['update-ref', '-d', 'refs/heads/main'])],
    ['no repository', (root: string) => fs.rmSync(path.join(root, '.git'), { recursive: true })],
  ])('every read answers or fails under a plan as outside one, in %s', async (_name, arrange) => {
    const root = repository({
      'a.ts': instance(`${EVERY_READ}\nconst name = JSON.stringify(answers)`),
    })
    arrange(root)
    const env = { ...GIT, GIT_CEILING_DIRECTORIES: path.dirname(root) }
    // Outside a plan: the same calls in a script, which writes what it was told.
    const out = `${root}-answers.json`
    const script = `const cp = require('node:child_process')\n${EVERY_READ}\nrequire('node:fs').writeFileSync(process.env.OUT, JSON.stringify(answers))`
    const applied = spawnSync(process.execPath, ['-e', script], {
      cwd: root,
      env: { ...process.env, ...env, OUT: out },
    })
    if (applied.status !== 0) throw new Error(applied.stderr.toString())

    const result = await runCli(root, ['plan', 'production', '--json'], env)

    const outside = JSON.parse(fs.readFileSync(out, 'utf8'))
    fs.rmSync(out)
    const made = JSON.parse(result.stdout)
    expect(made.notLoaded).toBeUndefined()
    expect(made.reason).toBeUndefined()
    expect(JSON.parse(made.instances[0].name)).toEqual(outside)
  })

  test('the line is said of the file that asked, though another imports it', async () => {
    const root = repository({
      'a.ts': instance(`const name = 'a'\n\ncp.execSync('make all')`),
    })

    const result = await runCli(root, ['plan', 'production'], GIT)

    expect(result.stdout).toContain('at packages/infra/environments/production/a.ts:6')
    expect(result.stdout).toContain('Nothing was planned for this environment.')
  })
})
