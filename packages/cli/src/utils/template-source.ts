import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { templatesRoot } from './copy-template'

/**
 * Where the templates this CLI carries came from: the commit of Zabaca/zbc
 * whose `packages/cli/templates/` they are.
 *
 * An app template is copied into a project once, by `zbc add`, and is the
 * project's from then on (ADR-0025). The project's stamp says which CLI copied
 * it, and this says which commit of the templates that CLI shipped, so a later
 * reader can tell a change the project made from an older copy of ours.
 *
 * Two places can answer. A published CLI carries `templates/source.json`, which
 * `publish-npm.yml` writes just before it packs and which is never committed.
 * A CLI run from a checkout of this repository has git. Anything else is
 * unknown, and unknown is not a guess: a CLI installed under a consumer's
 * `node_modules` sits inside the CONSUMER's repository, and its HEAD says
 * nothing about these files.
 */

/** Beside the app templates, in the published package only. */
export const SOURCE_FILE = 'source.json'

const COMMIT = /^[0-9a-f]{40}$/

function git(cwd: string, args: string[]): string | null {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (res.status !== 0 || res.error) return null
  return res.stdout.trim()
}

/** The commit the templates at `root` were taken from, or undefined when nothing says. */
export function templateCommit(root: string = templatesRoot()): string | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(root, SOURCE_FILE), 'utf8')) as {
      commit?: unknown
    }
    if (typeof parsed.commit === 'string' && COMMIT.test(parsed.commit)) return parsed.commit
  } catch {
    // No file, or one that does not read: fall through to git.
  }
  const top = git(root, ['rev-parse', '--show-toplevel'])
  // Only this repository's own checkout: the templates must be where this repository keeps them.
  if (!top || !sameFolder(path.join(top, 'packages/cli/templates'), root)) return undefined
  // A working tree that differs from HEAD is not any commit's templates.
  if (git(root, ['status', '--porcelain', '--', root]) !== '') return undefined
  const head = git(root, ['rev-parse', 'HEAD'])
  return head && COMMIT.test(head) ? head : undefined
}

function sameFolder(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b)
  } catch {
    return false
  }
}
