import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

/**
 * Is each file a module is about to run merged: on the project's main branch,
 * as its remote has it NOW, with the same content?
 *
 * For a change that cannot be taken back by applying again, a database
 * migration first among them. The answer is the remote's, never a local
 * `origin/main`: a CI checkout has none, and a laptop that is behind has a
 * stale one. Only the files named are compared, so nothing else a checkout
 * holds (an edited instance file, an unrelated commit) is refused.
 */

/**
 * The environment variable that lets named files through unmerged, as
 * `<database>:<file>@<content>`, comma-separated. It names one content of one
 * file for one database, so left set in a shell it allows nothing else.
 */
export const ALLOW_UNMERGED = 'ZBC_ALLOW_UNMERGED'

/** The folder as the main branch holds it. */
export interface MainFolder {
  /** `origin/main (1a2b3c4)`. */
  ref: string
  /** That branch's text of a file, by its path in the folder; undefined when it has none. */
  read(file: string): string | undefined
}

export interface RequireMergedOptions {
  /** How an error names the caller: `d1 "app-prod"`. */
  label: string
  /** The database the files would run on. */
  database: string
  projectRoot: string
  /** The folder, relative to the project root. */
  dir: string
  /** The files in it that would run, by path in the folder. */
  files: string[]
  /** The main branch, when it is not the one the remote's HEAD names. */
  branch?: string
  /** A difference of the module's own, for a file whose content is the same. */
  alsoDiffers?: (file: string, main: MainFolder) => string | undefined
}

/** Long enough for a first fetch, short enough that a stuck connection fails the apply. */
const GIT_TIMEOUT_MS = 120_000

/** Run git in `cwd`, or throw with what it said. */
function git(cwd: string, args: string[]): string {
  const env: Record<string, string | undefined> = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  // Set by a git hook that runs an apply, and each of them outranks `cwd`.
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'])
    delete env[key]
  const res = spawnSync('git', args, {
    cwd,
    env,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  })
  if (res.status !== 0 || res.error) {
    const said = res.stderr?.toString().trim() || res.error?.message || `exit ${res.status}`
    // A remote URL may carry a token.
    throw new Error(`git ${args[0]}: ${said.replace(/\/\/[^/@\s]+@/g, '//')}`)
  }
  return res.stdout.toString()
}

/** The remote asked: `origin`, or the only one there is. */
function remoteOf(top: string): string {
  const remotes = git(top, ['remote']).split('\n').filter(Boolean)
  if (remotes.includes('origin')) return 'origin'
  if (remotes.length === 1) return remotes[0]!
  throw new Error(
    remotes.length === 0
      ? 'this repository has no remote'
      : `this repository has no remote named origin, and several others (${remotes.join(', ')})`,
  )
}

/** The main branch's newest commit, fetched if this checkout does not hold it. */
function mainCommit(top: string, branch?: string): { name: string; commit: string } {
  const remote = remoteOf(top)
  const listed = git(top, [
    'ls-remote',
    '--symref',
    remote,
    branch === undefined ? 'HEAD' : `refs/heads/${branch}`,
  ])
  const name = branch ?? /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(listed)?.[1]
  if (name === undefined) {
    throw new Error(
      `${remote} does not say which branch is its main one: name it, requireMerged: { branch: 'main' }`,
    )
  }
  const sha = /^([0-9a-f]{40,})\t/m.exec(listed)?.[1]
  if (sha === undefined) throw new Error(`${remote} has no branch "${name}"`)
  const label = `${remote}/${name}`
  try {
    git(top, ['cat-file', '-e', `${sha}^{commit}`])
    return { name: label, commit: sha }
  } catch {
    // Not here yet. A shallow checkout stays one commit deep; a full one must
    // not be made shallow by asking.
    const shallow = git(top, ['rev-parse', '--is-shallow-repository']).trim() === 'true'
    git(top, [
      'fetch',
      '--quiet',
      '--no-tags',
      ...(shallow ? ['--depth=1'] : []),
      remote,
      `refs/heads/${name}`,
    ])
    return { name: label, commit: git(top, ['rev-parse', 'FETCH_HEAD']).trim() }
  }
}

/**
 * Throw, naming each file, unless every file is on the main branch as it reads
 * here, or is named in `ZBC_ALLOW_UNMERGED`. Call it before anything is
 * touched.
 */
export function requireMerged(opts: RequireMergedOptions): MainFolder {
  const local = new Map<string, string>()
  const onMain = new Map<string, string>()
  let main: MainFolder
  try {
    const top = fs.realpathSync(git(opts.projectRoot, ['rev-parse', '--show-toplevel']).trim())
    const folder = fs.realpathSync(path.resolve(opts.projectRoot, opts.dir))
    const inRepo = path.relative(top, folder).split(path.sep).join('/')
    if (inRepo === '..' || inRepo.startsWith('../')) {
      throw new Error(`${opts.dir} is outside this repository (${top})`)
    }
    const prefix = inRepo === '' ? '' : `${inRepo}/`
    const { name, commit } = mainCommit(top, opts.branch)
    const listed = git(top, ['ls-tree', '-r', '-z', commit, ...(prefix ? ['--', prefix] : [])])
    for (const entry of listed.split('\0')) {
      const found = /^\d+ blob ([0-9a-f]+)\t([\s\S]+)$/.exec(entry)
      if (found) onMain.set(found[2]!.slice(prefix.length), found[1]!)
    }
    // `hash-object` on a path applies the same line-ending filters as a commit,
    // so a checkout that rewrote them still compares equal.
    const present = opts.files.filter((f) => fs.existsSync(path.join(folder, f)))
    if (present.length > 0) {
      const ids = git(top, ['hash-object', '--', ...present.map((f) => prefix + f)]).split('\n')
      present.forEach((file, i) => local.set(file, ids[i]!))
    }
    main = {
      ref: `${name} (${commit.slice(0, 7)})`,
      read: (file) => {
        const id = onMain.get(file)
        return id === undefined ? undefined : git(top, ['cat-file', 'blob', id])
      },
    }
  } catch (err) {
    throw new Error(
      `${opts.label}: not migrating, and nothing was touched: requireMerged is on, and the main ` +
        `branch could not be read. ${(err as Error).message}`,
      { cause: err },
    )
  }

  const allowed = new Set((process.env[ALLOW_UNMERGED] ?? '').split(',').map((t) => t.trim()))
  const refused: Array<{ file: string; why: string; token: string }> = []
  const passed: string[] = []
  for (const file of opts.files) {
    const here = local.get(file)
    const there = onMain.get(file)
    const why =
      here === undefined
        ? 'cannot be read here'
        : there === undefined
          ? 'not on that branch'
          : there !== here
            ? "differs from that branch's"
            : opts.alsoDiffers?.(file, main)
    if (why === undefined) continue
    const token = `${opts.database}:${file}@${(here ?? '').slice(0, 12)}`
    if (allowed.has(token)) passed.push(file)
    else refused.push({ file, why, token })
  }

  if (refused.length > 0) {
    throw new Error(
      `${opts.label}: not migrating, and nothing was touched: requireMerged is on, and these files ` +
        `in ${opts.dir} are not what ${main.ref} holds:\n` +
        refused.map((r) => `  ${r.file} (${r.why})`).join('\n') +
        '\nCommit them, merge them into the main branch and push, then apply again. If that branch ' +
        'already has them, bring this checkout up to date.\n' +
        'To run exactly these files unmerged, this once, put this before the same command:\n' +
        `  ${ALLOW_UNMERGED}='${refused.map((r) => r.token).join(',')}'`,
    )
  }
  if (passed.length > 0) {
    console.warn(
      `  ⚠ ${opts.label}: running unmerged, allowed by ${ALLOW_UNMERGED}: ${passed.join(', ')}`,
    )
  }
  return main
}
