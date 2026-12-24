import { describe, expect, test } from 'bun:test'
import {
  commandLineArgs,
  gitRead,
  gitSearchPath,
  quietGitEnv,
  unsureGitVariable,
} from './git-reads'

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
    '-c core.fsmonitor=false status --porcelain',
    '-c alias.x=!rm rev-parse HEAD',
    '--exec-path=/tmp rev-parse HEAD',
    '-C /tmp rev-parse HEAD',
    'rev-parse --parseopt',
    'rev-parse --output=x',
    'describe --output=x',
    'describe --dirty',
    'describe --always --dirty=+',
    'describe --broken',
    'log -1 --format=%h',
    'log -1 --format=%h -- packages/web',
    'config --get remote.origin.url',
    'config --get core.hooksPath',
    'status',
    'status --porcelain -v',
    'status --porcelain packages',
    'commit -m x',
    'fetch',
    'ls-remote origin',
    'diff',
  ])('not git %s', (line) => {
    expect(gitRead(line.split(' '))).toBeUndefined()
  })
})

test('a GIT_ variable that may change an answer is named', () => {
  const own = { GIT_CONFIG_GLOBAL: '/g', GIT_DIR: '/own' }

  // As the CLI has it, or one that no read answers differently for.
  expect(
    unsureGitVariable(
      {
        HOME: '/h',
        GIT_CONFIG_GLOBAL: '/g',
        GIT_PAGER: 'cat',
        GIT_EDITOR: 'x',
        GIT_SSL_CAINFO: '/ca',
        GIT_SSH_COMMAND: 'ssh',
        GIT_HTTP_USER_AGENT: 'x',
      },
      own,
    ),
  ).toBeUndefined()
  for (const name of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_CONFIG_COUNT',
    'GIT_CONFIG_PARAMETERS',
    'GIT_CONFIG_GLOBAL',
    'GIT_NAMESPACE',
    'GIT_REPLACE_REF_BASE',
    'GIT_TRACE',
  ]) {
    expect(unsureGitVariable({ [name]: '/theirs' }, own)).toBe(name)
  }
})

test('the environment a read runs in writes nothing and fetches nothing', () => {
  expect(quietGitEnv({ HOME: '/h', PATH: '/theirs' }, '/usr/bin')).toEqual({
    HOME: '/h',
    PATH: '/usr/bin',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: 'none',
    GIT_TERMINAL_PROMPT: '0',
  })
})

test('git is not looked for inside the project or among its packages', () => {
  const path = '/usr/bin:/project/bin:/x/node_modules/.bin:.:bin::/projects/other/bin:/project'

  expect(gitSearchPath(path, '/project')).toBe('/usr/bin:/projects/other/bin')
})
