import { describe, expect, test } from 'bun:test'
import { commandLineArgs, gitRead, gitSearchPath, quietGitEnv } from './git-reads'

describe('a git command line', () => {
  test.each([
    ['git rev-parse HEAD', ['rev-parse', 'HEAD']],
    ['  git   describe --tags --always ', ['describe', '--tags', '--always']],
    ["git log -1 --format='%h %s'", ['log', '-1', '--format=%h %s']],
    [
      'git log -1 --format="%H" -- "packages/my app"',
      ['log', '-1', '--format=%H', '--', 'packages/my app'],
    ],
    ['git describe --match "v*"', ['describe', '--match', 'v*']],
    ['git rev-parse HEAD^{commit}', ['rev-parse', 'HEAD^{commit}']],
  ])('is read into its arguments: %s', (line, args) => {
    expect(commandLineArgs(line)).toEqual(args)
  })

  test.each([
    'git rev-parse HEAD; rm x',
    'git rev-parse HEAD && rm x',
    'git rev-parse HEAD || echo dev',
    'git rev-parse HEAD | cat',
    'git rev-parse HEAD & rm x',
    'git rev-parse HEAD\nrm x',
    'git rev-parse HEAD > x',
    'git rev-parse HEAD 2>/dev/null',
    'git rev-parse $(rm x)',
    'git rev-parse `rm x`',
    'git log -1 --format="%h $(rm x)"',
    'git log -1 --format="%h `rm x`"',
    'git describe --match v*',
    'git -C ~ rev-parse HEAD #',
    'FOO=1 git rev-parse HEAD',
    '/usr/bin/git rev-parse HEAD',
    '"git" rev-parse HEAD',
    'gitk',
    'git',
    'rm x',
  ])('is not one if a shell would read more in it: %s', (line) => {
    expect(commandLineArgs(line)).toBeUndefined()
  })
})

describe('what a file may ask git', () => {
  test.each([
    'rev-parse HEAD',
    'rev-parse --short=12 HEAD~1',
    'rev-parse --abbrev-ref HEAD',
    'rev-parse --show-toplevel',
    'describe --tags --always --abbrev=8',
    'describe --match v* --exclude=*-rc HEAD',
    'log -1 --format=%h',
    'log -n 1 --pretty=oneline origin/main',
    'log -n1 --oneline -- packages/web',
    'log --max-count=1 --format=%cI --date=iso-strict --no-merges',
    'config --get remote.origin.url',
    'config --global --get user.email',
  ])('git %s', (line) => {
    expect(gitRead(line.split(' '))).toEqual({ worktree: false })
  })

  test.each([
    'status --porcelain',
    'status --porcelain=v2 -z --untracked-files=no -- packages',
    'status -uno --porcelain --branch',
  ])('git %s, which compares the working tree', (line) => {
    expect(gitRead(line.split(' '))).toEqual({ worktree: true })
  })

  test.each([
    ['describe --always --dirty', '-dirty'],
    ['describe --always --dirty=+', '+'],
  ])('git %s is asked in two halves, neither of which writes', (line, mark) => {
    expect(gitRead(line.split(' '))).toEqual({
      worktree: true,
      dirty: { args: ['describe', '--always'], mark },
    })
  })

  test.each([
    '-c core.fsmonitor=false status --porcelain',
    '-c alias.x=!rm rev-parse HEAD',
    '--exec-path=/tmp rev-parse HEAD',
    '-C /tmp rev-parse HEAD',
    '--paginate log -1 --format=%h',
    'rev-parse --parseopt',
    'rev-parse --output=x',
    'describe --output=x',
    'describe --broken',
    'describe --dirty HEAD',
    'log -1',
    'log --format=%h',
    'log -2 --format=%h',
    'log -1 --format=%G?',
    'log -1 --format=%h%+GS',
    'log -1 --format=mine',
    'log -1 --format=%h --show-signature',
    'log -1 --format=%h -p',
    'log -1 --format=%h --ext-diff',
    'log -1 --format=%h --textconv',
    'log -1 --format=%h --output=x',
    'status',
    'status --porcelain -v',
    'status --porcelain packages',
    'config user.name someone',
    'config --get a.b c',
    'config --unset a.b',
    'config --get --edit',
    'commit -m x',
    'fetch',
    'ls-remote origin',
    'diff',
    'gc',
  ])('not git %s', (line) => {
    expect(gitRead(line.split(' '))).toBeUndefined()
  })
})

test('the environment git reads in runs nothing, writes nothing and fetches nothing', () => {
  const own = { GIT_CONFIG_GLOBAL: '/g', GIT_DIR: '/own', PATH: '/usr/bin:/project/bin' }
  const asked = {
    HOME: '/h',
    PATH: '/somewhere/else',
    GIT_CONFIG_GLOBAL: '/theirs',
    GIT_CONFIG_SYSTEM: '/theirs',
    GIT_DIR: '/elsewhere',
    GIT_EXTERNAL_DIFF: 'x',
    GIT_CONFIG_PARAMETERS: "'core.pager=x'",
    GIT_TRACE: '/tmp/trace',
    GIT_EXEC_PATH: '/tmp',
  }

  expect(quietGitEnv(asked, own, '/project')).toEqual({
    HOME: '/h',
    PATH: '/usr/bin',
    GIT_CONFIG_GLOBAL: '/g',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: 'none',
    GIT_TERMINAL_PROMPT: '0',
  })
})

test('git is not looked for inside the project, among its packages or beside the file', () => {
  const path = '/usr/bin:/project/bin:/x/node_modules/.bin:.:bin::/projects/other/bin:/project'

  expect(gitSearchPath(path, '/project')).toBe('/usr/bin:/projects/other/bin')
})
