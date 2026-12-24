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
  test('its reads answer as they would an apply, and run and write nothing', async () => {
    const root = repository({
      'a.ts': instance(`
        const text = (b) => b.toString().trim()
        const sha = text(cp.execSync('git rev-parse --short=12 HEAD'))
        const said = [
          text(cp.execFileSync('git', ['log', '-1', '--format=%h', '--abbrev=12'])),
          text(cp.spawnSync('git', ['rev-parse', '--short=12', 'HEAD']).stdout),
          text(Bun.spawnSync(['git', 'rev-parse', '--short=12', 'HEAD']).stdout),
          text(Bun.spawnSync({ cmd: ['git', 'rev-parse', '--short=12', 'HEAD'] }).stdout),
          cp.execSync('git rev-parse --abbrev-ref HEAD', { encoding: 'utf8', stdio: 'inherit' }).trim(),
          cp.execSync('git describe --always --dirty --abbrev=12', { encoding: 'utf8' }).trim(),
          cp.execSync('git status --porcelain --untracked-files=no', { encoding: 'utf8' }).trim(),
          text(cp.execSync('git config --get core.pager')).split('/').at(-1),
        ]
        const name = [sha, ...said].join(' ')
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
    expect(JSON.parse(result.stdout).instances[0].name).toBe(
      `${sha} ${sha} ${sha} ${sha} ${sha} main ${sha}  pager`,
    )
    // The same settings do start their programs outside the hold.
    spawnSync('git', ['status', '--porcelain'], { cwd: root, env: { ...process.env, ...GIT } })
    spawnSync('git', ['log', '-1', '--format=%h'], { cwd: root, env: { ...process.env, ...GIT } })
    expect(traps.ran()).toContain('ran-fsmonitor')
    expect(traps.ran()).toContain('ran-gpg')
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

  test.each([
    ['a changed tree', 'two\n', '-dirty'],
    ['an untouched one', 'one\n', ''],
  ])('describe --dirty of %s answers as git does', async (_name, content, suffix) => {
    const root = repository({
      'a.ts': instance(`
        const name = [
          cp.execSync('git describe --always --dirty --abbrev=12', { encoding: 'utf8' }).trim(),
          String(cp.spawnSync('git', ['describe', '--always', '--dirty', '--abbrev=12']).stdout).trim(),
          String(Bun.spawnSync(['git', 'describe', '--always', '--dirty', '--abbrev=12']).stdout).trim(),
        ].join(' ')
      `),
    })
    fs.writeFileSync(path.join(root, 'tracked'), content)
    fs.utimesSync(path.join(root, 'tracked'), new Date(1000), new Date(1000))
    const index = fs.readFileSync(path.join(root, '.git', 'index'))

    const result = await plan(root)

    expect(fs.readFileSync(path.join(root, '.git', 'index'))).toEqual(index)
    const sha = git(root, ['rev-parse', '--short=12', 'HEAD'])
    const said = `${sha}${suffix}`
    expect(JSON.parse(result.stdout).instances[0].name).toBe(`${said} ${said} ${said}`)
    expect(git(root, ['describe', '--always', '--dirty', '--abbrev=12'])).toBe(said)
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
