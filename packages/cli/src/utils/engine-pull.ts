import { spawnSync } from 'node:child_process'
import { git, gitPrefix, gitTopLevel, subtreePull, VENDOR_PREFIX } from './subtree'

/**
 * The engine's pull, around `git subtree pull`, for the two ways it has failed
 * in a real project:
 *
 *   - **A squash-merged pull request.** `subtree pull` finds what it last pulled
 *     by the trailers on a commit whose tree is upstream's. A squash merge drops
 *     that commit and either loses the trailers or leaves them on a commit whose
 *     tree is the whole project, so the pull refuses or conflicts everywhere.
 *     The link is rebuilt from what the history and the stamp still say.
 *   - **A file taken early.** A project that copied one file of a later release
 *     into the prefix conflicts with that release, though it edited nothing. A
 *     conflicted file that is byte for byte one upstream published is replaced;
 *     any other is the project's own work, and the merge is aborted.
 *
 * `git` is always run at the top level with the prefix as git sees it.
 */

export interface PullResult {
  /** The upstream commit pulled. */
  target: string
  /** The upstream commit the link was rebuilt on, when the pull needed it. */
  reconnected: string | null
  /** Repository-relative files that conflicted and read like an older published version. */
  replaced: string[]
  /** The pull took the engine to a commit behind the one last pulled. */
  back: boolean
}

export class SubtreeConflict extends Error {
  /**
   * The commit that rebuilt the subtree's link, when the pull needed one. It is
   * undone with the rest, and a pull by hand needs it: fast-forward to it first.
   */
  link: string | null = null
  constructor(readonly files: string[]) {
    super(`the pull conflicts with this project's own edits in ${files.join(', ')}`)
  }
}

export class OlderRef extends Error {
  constructor(
    readonly ref: string,
    readonly last: string,
  ) {
    super(
      `${ref} is older than what this project last pulled (zbc-core ${last.slice(0, 7)}): pulling it would take the engine back.`,
    )
  }
}

/** git's stdout, or null when it fails. */
function ask(cwd: string, args: string[]): string | null {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  return res.status === 0 && !res.error ? res.stdout.trim() : null
}

const commitOf = (top: string, ref: string) =>
  ask(top, ['rev-parse', '--verify', '-q', `${ref}^{commit}`])

/** The commit for a sha or tag, fetched from upstream when this clone does not hold it. */
function upstreamCommit(top: string, url: string, ref: string): string | null {
  if (/^[0-9a-f]{40}$/.test(ref)) {
    const held = commitOf(top, ref)
    if (held) return held
  }
  if (ask(top, ['fetch', '--quiet', '--no-tags', url, ref]) === null) return null
  return commitOf(top, 'FETCH_HEAD')
}

function differingFiles(top: string, commit: string, prefix: string): number {
  const out = ask(top, [
    'diff-tree',
    '-r',
    '--no-renames',
    '--name-only',
    `${commit}^{tree}`,
    `HEAD:${prefix}`,
  ])
  return out === null ? Number.POSITIVE_INFINITY : out.split('\n').filter(Boolean).length
}

const trailers = (body: string) =>
  [...body.matchAll(/^\s*git-subtree-split: ([0-9a-f]{7,64})\s*$/gm)].map((m) => m[1]!)

const squashGrep = (prefix: string) =>
  `--grep=^git-subtree-dir: ${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/*$`

/**
 * Put back the commit `git subtree pull` looks for, when the history no longer
 * has it: a squash commit holding upstream's tree, merged into HEAD without
 * changing a file. Returns that commit and the upstream one it stands for, or
 * null when the history is sound (or says nothing to rebuild from).
 */
function reconnect(
  top: string,
  prefix: string,
  url: string,
  stampRef?: string,
): { base: string; link: string } | null {
  const grep = squashGrep(prefix)
  const latest = ask(top, ['log', '-1', grep, '--format=%H', 'HEAD']) || null
  const body = latest ? (ask(top, ['show', '-s', '--format=%B', latest]) ?? '') : ''
  // A `subtree push --rejoin` commit: git reads those its own way.
  if (/^git-subtree-mainline:/m.test(body)) return null

  // A squash commit's tree is upstream's own, the engine at its root; the commit a
  // squash merge leaves holds the whole project. Asked of the tree, not of the
  // trailer's commit, which a clone of the project does not hold.
  const split = trailers(body).length === 1 ? trailers(body)[0]! : null
  const sound =
    latest !== null && ask(top, ['cat-file', '-e', `${latest}:src/define-module.ts`]) !== null
      ? split
      : null

  // Only a tag or a commit names one version; a branch would name today's.
  const stamped =
    stampRef && /^(zbc-core-v[\w.-]+|[0-9a-f]{40})$/.test(stampRef) ? stampRef : undefined
  if (latest === null && !stamped) return null

  const candidates = sound
    ? stamped
      ? [stamped]
      : []
    : [
        ...trailers(ask(top, ['log', grep, '--format=%B', 'HEAD']) ?? ''),
        ...(stamped ? [stamped] : []),
      ]
  let best: { commit: string; differs: number } | null = null
  for (const ref of new Set(candidates)) {
    const commit = upstreamCommit(top, url, ref)
    if (!commit) continue
    const differs = differingFiles(top, commit, prefix)
    if (!best || differs < best.differs) best = { commit, differs }
  }
  if (!best) return null
  if (sound) {
    const current = upstreamCommit(top, url, sound)
    if (!current || differingFiles(top, current, prefix) <= best.differs) return null
  }
  // A shallow clone hides the squash commit that is there.
  if (ask(top, ['rev-parse', '--is-shallow-repository']) === 'true') {
    throw new Error(
      `This is a shallow clone, whose history does not show what ${prefix}/ was last pulled from. Run \`git fetch --unshallow\`, then this again.`,
    )
  }

  // git's log, newest first, must meet this commit before the one the squash
  // merge left, so it has to be dated after HEAD; and before the squash commit
  // the pull is about to make, so it may not be dated in the future. Within
  // HEAD's own second, wait it out.
  const headTime = Number(ask(top, ['show', '-s', '--format=%ct', 'HEAD']) ?? 0)
  const wait = (headTime + 1) * 1000 - Date.now()
  if (wait > 0 && wait <= 2000) Bun.sleepSync(wait)
  // A HEAD dated further ahead than that is another machine's clock.
  const date = `${Math.max(Math.floor(Date.now() / 1000), headTime + 1)} +0000`
  const commitTree = (args: string[]) => {
    const res = spawnSync('git', ['commit-tree', ...args], {
      cwd: top,
      encoding: 'utf8',
      env: { ...process.env, GIT_COMMITTER_DATE: date },
    })
    if (res.status !== 0) throw new Error(`git commit-tree failed: ${res.stderr}`)
    return res.stdout.trim()
  }
  const squash = commitTree([
    `${best.commit}^{tree}`,
    '-m',
    `Squashed '${prefix}/' content from commit ${best.commit.slice(0, 7)}\n\ngit-subtree-dir: ${prefix}\ngit-subtree-split: ${best.commit}`,
  ])
  const merge = commitTree([
    'HEAD^{tree}',
    '-p',
    'HEAD',
    '-p',
    squash,
    '-m',
    `zbc update: link ${prefix}/ to zbc-core again (its squash commit was lost)`,
  ])
  git(top, ['reset', '--quiet', '--soft', merge])
  return { base: best.commit, link: merge }
}

/** Every blob upstream has ever held at a path, up to the commit pulled. */
function publishedBlobs(top: string, target: string, file: string): Set<string> {
  const log =
    ask(top, ['log', target, '--format=', '--raw', '--no-abbrev', '--no-renames', '--', file]) ?? ''
  const blobs = new Set<string>()
  for (const line of log.split('\n')) {
    const match = /^:\d+ \d+ ([0-9a-f]+) ([0-9a-f]+) /.exec(line)
    if (match) blobs.add(match[1]!).add(match[2]!)
  }
  return blobs
}

/**
 * Finish a conflicted pull whose every conflicted file is an upstream version,
 * or abort it whole. Throws `SubtreeConflict` naming the files that are not, and
 * `failure` when the merge stopped for something else (a hook of the project's).
 */
function resolvePublished(top: string, prefix: string, target: string, failure: unknown): string[] {
  const stages = new Map<string, Map<string, string>>()
  for (const entry of git(top, ['ls-files', '-u', '-z']).split('\0')) {
    const match = /^\d+ ([0-9a-f]+) ([123])\t([\s\S]+)$/.exec(entry)
    if (!match) continue
    const [, blob, stage, file] = match
    if (!stages.has(file!)) stages.set(file!, new Map())
    stages.get(file!)!.set(stage!, blob!)
  }
  if (stages.size === 0) {
    git(top, ['merge', '--abort'])
    throw failure
  }
  const own: string[] = []
  const published: { file: string; theirs: boolean }[] = []
  for (const [file, held] of stages) {
    const ours = held.get('2')
    const inPrefix = file.startsWith(`${prefix}/`)
    if (inPrefix && ours && publishedBlobs(top, target, file.slice(prefix.length + 1)).has(ours)) {
      published.push({ file, theirs: held.has('3') })
    } else own.push(file)
  }
  if (own.length > 0) {
    git(top, ['merge', '--abort'])
    throw new SubtreeConflict(own.toSorted())
  }
  for (const { file, theirs } of published) {
    if (theirs) {
      git(top, ['checkout', '--theirs', '--', file])
      git(top, ['add', '--', file])
    } else git(top, ['rm', '--quiet', '-f', '--', file])
  }
  git(top, ['commit', '--quiet', '--no-edit', '--no-verify'])
  return published.map((p) => p.file).toSorted()
}

export function mergeInProgress(cwd: string): boolean {
  return ask(cwd, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']) !== null
}

/** The upstream commit the newest squash commit in the history holds, when it can be had. */
function lastPulled(top: string, prefix: string, url: string): string | null {
  const body = ask(top, ['log', '-1', squashGrep(prefix), '--format=%B', 'HEAD']) ?? ''
  if (/^git-subtree-mainline:/m.test(body)) return null
  const split = trailers(body)
  return split.length === 1 ? upstreamCommit(top, url, split[0]!) : null
}

/**
 * Pull `ref` into the engine's prefix. The caller has checked the tree is clean
 * and, on a throw, puts HEAD back: a rebuilt link is a commit. A ref older than
 * the last one pulled is refused unless `older` says it was asked for by name.
 */
export function pullEngine(
  projectRoot: string,
  opts: { url: string; ref: string; stampRef?: string; older?: boolean },
): PullResult {
  const top = gitTopLevel(projectRoot) ?? projectRoot
  const prefix = gitPrefix(projectRoot, VENDOR_PREFIX)
  const rebuilt = reconnect(top, prefix, opts.url, opts.stampRef)
  git(top, ['fetch', '--quiet', '--no-tags', opts.url, opts.ref])
  const target = git(top, ['rev-parse', 'FETCH_HEAD^{commit}']).trim()
  const last = lastPulled(top, prefix, opts.url)
  const back =
    last !== null &&
    last !== target &&
    ask(top, ['merge-base', '--is-ancestor', target, last]) !== null
  if (back && !opts.older) throw new OlderRef(opts.ref, last!)
  let replaced: string[] = []
  try {
    subtreePull(projectRoot, { url: opts.url, ref: opts.ref })
  } catch (err) {
    if (!mergeInProgress(top)) throw err
    try {
      replaced = resolvePublished(top, prefix, target, err)
    } catch (failure) {
      if (failure instanceof SubtreeConflict) failure.link = rebuilt?.link ?? null
      throw failure
    }
  }
  return { target, reconnected: rebuilt?.base ?? null, replaced, back }
}

export interface PrefixAudit {
  /** Files that differ from the version pulled: the project's edits. */
  edited: string[]
  /** Files that differ from it and read as an earlier release: not edits, but not current. */
  older: string[]
  /** Files the version pulled does not ship. */
  own: string[]
  /** Files the version pulled ships that the project removed. */
  removed: string[]
}

/** Compare what HEAD holds under the engine's prefix with the commit pulled, blob for blob. */
export function auditPrefix(projectRoot: string, target: string): PrefixAudit {
  const top = gitTopLevel(projectRoot) ?? projectRoot
  const prefix = gitPrefix(projectRoot, VENDOR_PREFIX)
  const audit: PrefixAudit = { edited: [], older: [], own: [], removed: [] }
  const out = git(top, [
    'diff-tree',
    '-r',
    '--no-renames',
    '--name-status',
    `${target}^{tree}`,
    `HEAD:${prefix}`,
  ])
  for (const line of out.split('\n').filter(Boolean)) {
    const [status, file] = line.split('\t') as [string, string]
    if (status === 'A') audit.own.push(file)
    else if (status === 'D') audit.removed.push(file)
    else {
      const held = ask(top, ['rev-parse', `HEAD:${prefix}/${file}`])
      const older = held !== null && publishedBlobs(top, target, file).has(held)
      audit[older ? 'older' : 'edited'].push(file)
    }
  }
  return audit
}
