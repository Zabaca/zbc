import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { git, gitTopLevel } from './subtree'

/**
 * What lets `zbc update` promise that a failed run costs nothing. It goes back
 * with `git reset --hard`, so it may only start where that loses nothing: no git
 * operation half done, and no edit git was told not to see. A run that is killed
 * cannot go back by itself, so it leaves a note saying where it began.
 */

const OPERATIONS: [string, string][] = [
  ['MERGE_HEAD', 'a merge'],
  ['CHERRY_PICK_HEAD', 'a cherry-pick'],
  ['REVERT_HEAD', 'a revert'],
  ['rebase-merge', 'a rebase'],
  ['rebase-apply', 'a rebase or `git am`'],
  ['sequencer', 'a cherry-pick or revert of several commits'],
  ['BISECT_LOG', 'a bisect'],
]

const gitPath = (cwd: string, name: string) =>
  path.resolve(cwd, git(cwd, ['rev-parse', '--git-path', name]).trim())

/** The git operation under way here, or null. */
export function operationInProgress(cwd: string): string | null {
  return OPERATIONS.find(([file]) => fs.existsSync(gitPath(cwd, file)))?.[1] ?? null
}

/** True when a path, or a folder on the way to it from `root`, is a symbolic link. */
export function throughLink(root: string, file: string): boolean {
  let at = root
  for (const part of path.relative(root, file).split(path.sep)) {
    at = path.join(at, part)
    try {
      if (fs.lstatSync(at).isSymbolicLink()) return true
    } catch {
      return false
    }
  }
  return false
}

/**
 * Files marked assume-unchanged or skip-worktree that no longer read as git has
 * them: `git status` calls the tree clean, and `git reset --hard` erases them.
 * One that is not on disk (a sparse checkout) has nothing to lose.
 */
export function hiddenEdits(cwd: string): string[] {
  const top = gitTopLevel(cwd) ?? cwd
  return git(top, ['ls-files', '-v', '-s', '-z'])
    .split('\0')
    .flatMap((entry) => {
      const match = /^([a-z]|S) (\d+) ([0-9a-f]+) \d\t([\s\S]+)$/.exec(entry)
      if (!match) return []
      const [, , mode, blob, file] = match as unknown as string[]
      const on = path.join(top, file!)
      let stat: fs.Stats
      try {
        stat = fs.lstatSync(on)
      } catch {
        return []
      }
      if (mode === '160000') return []
      const held = stat.isSymbolicLink()
        ? spawnSync('git', ['hash-object', '--stdin'], {
            cwd: top,
            input: fs.readlinkSync(on),
            encoding: 'utf8',
          }).stdout.trim()
        : git(top, ['hash-object', '--', file!]).trim()
      return held === blob ? [] : [file!]
    })
}

const note = (cwd: string) => gitPath(cwd, 'zbc-update-started')

export function markStarted(cwd: string, start: string): void {
  fs.writeFileSync(note(cwd), `${start}\n`)
}

export function markFinished(cwd: string): void {
  fs.rmSync(note(cwd), { force: true })
}

/** Where a run that never finished began, or null. */
export function unfinishedRun(cwd: string): string | null {
  try {
    return fs.readFileSync(note(cwd), 'utf8').trim() || null
  } catch {
    return null
  }
}

/**
 * The command back to `start` that loses nothing: what is in the tree goes to a
 * stash, and `--keep` leaves what git was told not to see.
 */
export function wayBack(cwd: string, start: string): string {
  return [
    ...(fs.existsSync(gitPath(cwd, 'MERGE_HEAD')) ? ['git merge --abort'] : []),
    'git stash push --include-untracked',
    `git reset --keep ${start.slice(0, 12)}`,
  ].join(' && ')
}
