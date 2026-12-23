import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { spawnSync } from 'node:child_process'
import { isMap, isScalar, isSeq, parseDocument } from 'yaml'
import { gitTopLevel, projectSubdir } from './subtree'
import { throughLink } from './update-guard'
import { compareVersions } from './vendor-stamp'

/**
 * The CLI version a project runs. A project that names none runs whatever npm
 * serves that day, so a release reaches its unattended deploys by itself, ahead
 * of the engine it vendored. `zbc init` writes the pin and `zbc update` moves it
 * with the engine. A pin is never moved back, never written through a link, and
 * where the repository holds several projects, a call moves only when the folder
 * it runs in is certain to be this one's. Every other one is listed.
 */

const VERSION = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?`
const EXACT = new RegExp(`^${VERSION}$`)
const RUNNER = String.raw`\b(?:bunx|bun x|npx|pnpm dlx|yarn dlx)(?: --bun| --yes| -y)* @zabaca\/zbc`
const COMMENT = /^\s*(#|\/\/|\*|\/\*)/
/** A version, range or tag, as opposed to a placeholder in a message (`@<version>`, `@${v}`). */
const SPECIFIER = /^([\^~=*]|[<>]=?\s*\d|v?\d|(latest|next|beta)$)/
/** In a file that deploys, any word is a dist-tag and `$` is a version decided when it runs. */
const TAG = /^[A-Za-z][\w.-]*$/
/** Where a script leaves the folder its step started in. */
const MOVES = /\b(cd|pushd|popd)\b|--cwd|\s-C\s|GITHUB_WORKSPACE/g
/** `zbc update` is how a project moves up, so a call to it is meant to float. */
const UPDATE_CALL = /^(@latest)?\s+update\b/

export interface PinMoves {
  /** `file: what changed`, one per file rewritten. */
  moved: string[]
  /** `file:line  text` for the CLI named where it was not moved, with why. */
  left: string[]
  /** `file:line  text` for a test quoting a workflow call that was rewritten. */
  quoted: string[]
}

const newer = (found: string, version: string) =>
  compareVersions(found.replace(/[-+].*$/, ''), version.replace(/[-+].*$/, '')) > 0

/** `old` moved to `version`, unless it is already ahead of it. */
const forward = (old: string, version: string) => (newer(old, version) ? old : version)

const exactPins = (text: string, version: string) =>
  text.replace(
    new RegExp(`(@zabaca/zbc@)(${VERSION})`, 'g'),
    (_, lead, old) => `${lead}${forward(old, version)}`,
  )

/** A workflow's text with every call to the CLI on `version`. Comment lines are left as they are. */
export function pinWorkflow(text: string, version: string): string {
  const floating = new RegExp(`(${RUNNER})(@latest(?![\\w.-])|(?=\\s|$|["'\`);|&]))`, 'g')
  return text
    .split('\n')
    .map((line) =>
      COMMENT.test(line)
        ? line
        : exactPins(line, version).replace(floating, (call, lead, spec, at, whole) =>
            UPDATE_CALL.test(whole.slice(at + lead.length)) ? call : `${lead}@${version}`,
          ),
    )
    .join('\n')
}

/** A package.json's text with every exact pin of the CLI on `version`. A range is left. */
export function pinManifest(text: string, version: string): string {
  return exactPins(
    text.replace(
      new RegExp(`("@zabaca/zbc"\\s*:\\s*")(${VERSION})(")`, 'g'),
      (_, lead, old, end) => `${lead}${forward(old, version)}${end}`,
    ),
    version,
  )
}

/** How a file's calls run: a workflow and a script deploy; other code only talks about them. */
type Kind = 'workflow' | 'script' | 'code'

/** Why a line that names the CLI is not on `version`, or null when nothing is owed. */
function owed(line: string, version: string, kind: Kind, pinned = true): string | null {
  if (COMMENT.test(line)) return null
  const dependency = /"@zabaca\/zbc"\s*:\s*"([^"]+)"/.exec(line)?.[1]
  if (dependency !== undefined && !/^(workspace|file|link):/.test(dependency)) {
    if (dependency === version) return null
    if (!EXACT.test(dependency)) return 'not an exact version'
    return newer(dependency, version) ? 'newer than this CLI' : 'another version'
  }
  for (const match of line.matchAll(/@zabaca\/zbc(?![\w-])(@([^\s"'`);|&\\]+))?/g)) {
    const spec = match[2]
    const end = match.index + '@zabaca/zbc'.length
    if (UPDATE_CALL.test(line.slice(end))) continue
    if (spec === undefined) {
      if (kind === 'workflow') return 'names no version, in a form zbc does not rewrite'
      // Elsewhere an unnamed call runs the version the project installed.
      const called = new RegExp(`${RUNNER}$`).test(line.slice(0, end))
      if (kind === 'script' && called && !pinned) {
        return 'names no version, and package.json pins none'
      }
    } else if (EXACT.test(spec)) {
      if (spec !== version) return newer(spec, version) ? 'newer than this CLI' : 'another version'
    } else if (kind !== 'code' && spec.startsWith('$')) {
      return 'the version is decided when it runs'
    } else if (SPECIFIER.test(spec) || (kind !== 'code' && TAG.test(spec))) {
      return 'not an exact version'
    }
  }
  return null
}

const shownAt = (file: string, line: number, text: string, why: string) =>
  `${file}:${line}  ${text.trim().slice(0, 120)}  (${why})`

function lines(cwd: string, args: string[]): string[] {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  // `git grep` exits 1 on no match, which is an empty list here.
  return res.error ? [] : res.stdout.split(args.includes('-z') ? '\0' : '\n').filter(Boolean)
}

/** `git grep` hits, as file, line number and trimmed text. */
function grep(cwd: string, pattern: string, paths: string[]) {
  return lines(cwd, ['grep', '-n', '-I', '-E', pattern, '--', ...paths]).map((hit) => {
    const [file, line, ...rest] = hit.split(':')
    return { file: file!, line: Number(line), text: rest.join(':').trim() }
  })
}

/** The CLI calls on a line, each up to the quote or escape that ends it. */
const callsOn = (line: string): string[] =>
  (line.match(new RegExp(`${RUNNER}[^'"\`\\\\]*`, 'g')) ?? []).map((call) => call.trim())

const skipped = (file: string) => /(^|\/)(vendor|node_modules)\//.test(file)

/** The other zbc projects of this repository, as folders from its top. */
function otherProjects(top: string, mine: string): string[] {
  return lines(top, ['ls-files', '-z', '--', 'zbc.config.ts', '*/zbc.config.ts'])
    .filter((file) => !/(^|\/)(vendor|node_modules|templates|fixtures|test)\//.test(file))
    .map((file) => (path.posix.dirname(file) === '.' ? '' : path.posix.dirname(file)))
    .filter((dir) => dir !== mine)
}

const folder = (dir: string) => path.posix.normalize(dir).replace(/^(\.\/?)$|\/$/, '')

interface Run {
  from: number
  to: number
  script: string
  /** The step's folder from the repository's top, or null when the file does not settle it. */
  dir: string | null
}

/** Every `run` of a workflow or composite action, with where it sits in the text. */
function runs(text: string): Run[] {
  const doc = parseDocument(text)
  if (doc.errors.length > 0) return []
  const root = doc.contents
  if (!isMap(root)) return []
  const out: Run[] = []
  const inherited = (node: unknown, fallback: unknown) =>
    (isMap(node) ? node.getIn(['defaults', 'run', 'working-directory']) : undefined) ?? fallback
  const steps = (list: unknown, fallback: unknown) => {
    if (!isSeq(list)) return
    for (const step of list.items) {
      if (!isMap(step)) continue
      const run = step.get('run', true)
      if (!isScalar(run) || !run.range) continue
      const dir = String(step.get('working-directory') ?? fallback ?? '')
      out.push({
        from: run.range[0],
        to: run.range[1],
        script: String(run.value),
        dir: dir.includes('$') ? null : folder(dir || '.'),
      })
    }
  }
  const top = inherited(root, undefined)
  const jobs = root.get('jobs')
  if (isMap(jobs)) {
    for (const { value: job } of jobs.items) {
      if (isMap(job)) steps(job.get('steps'), inherited(job, top))
    }
  }
  // A composite action's steps, or a fragment with no jobs.
  steps(root.getIn(['runs', 'steps']), undefined)
  steps(root.get('steps'), top)
  return out
}

/** The folder a call on this line runs in, or null when it is not certain. */
function calledIn(line: string, run: Run): string | null {
  const script = run.script
    .split('\n')
    .filter((each) => !COMMENT.test(each))
    .join('\n')
  const moves = script.match(MOVES) ?? []
  if (moves.length === 0) return run.dir
  // The one certain move: named outright, on the call's own line, from the top.
  if (moves.length > 1 || run.dir !== '') return null
  const into =
    /(?:^\s*(?:-\s+)?(?:run:\s*)?cd\s+["']?([\w./-]+)["']?\s*&&\s*(?=.*@zabaca\/zbc))|--cwd[= ]["']?([\w./-]+)/.exec(
      line,
    )
  const named = into?.[1] ?? into?.[2]
  return named === undefined ? null : folder(named)
}

/** Every folder of the repository, from its top, which is `''`. */
function foldersOf(top: string): Set<string> {
  const folders = new Set([''])
  for (const file of lines(top, ['ls-files', '-z'])) {
    for (let dir = path.posix.dirname(file); dir !== '.'; dir = path.posix.dirname(dir)) {
      folders.add(dir)
    }
  }
  return folders
}

/**
 * Which lines of a workflow may be rewritten for the project at `mine`. A folder
 * the repository does not have (a checkout into `repo/`, one a step makes) is
 * not placed in any project.
 */
function mineOf(text: string, mine: string, others: string[], folders: Set<string>) {
  if (others.length === 0) return () => true
  const projects = [mine, ...others].toSorted((a, b) => b.length - a.length)
  // zbc walks up from where it runs to the nearest project.
  const projectOf = (dir: string) =>
    projects.find((project) => project === '' || `${dir}/`.startsWith(`${project}/`))
  const blocks = runs(text)
  const rows = text.split('\n')
  let offset = 0
  const spans = rows.map((line) => {
    const span = { from: offset, to: offset + line.length }
    offset = span.to + 1
    return span
  })
  return (i: number) => {
    const run = blocks.find((each) => each.from <= spans[i]!.to && each.to > spans[i]!.from)
    const dir = run ? calledIn(rows[i]!, run) : null
    return dir !== null && folders.has(dir) && projectOf(dir) === mine
  }
}

export async function movePins(projectRoot: string, version: string): Promise<PinMoves> {
  const moves: PinMoves = { moved: [], left: [], quoted: [] }
  const top = gitTopLevel(projectRoot) ?? projectRoot
  const mine = projectSubdir(projectRoot)
  const others = otherProjects(top, mine)
  const folders = foldersOf(top)

  let manifest = ''
  try {
    manifest = await fs.readFile(path.join(projectRoot, 'package.json'), 'utf8')
  } catch {}
  const pinned = /"@zabaca\/zbc"\s*:/.test(manifest)

  /** Rewrite one file, leaving and saying what is not mine. Returns the lines it had that moved. */
  const rewrite = async (
    base: string,
    shown: string,
    kind: Kind,
    mayMove: (text: string) => (line: number, text: string) => boolean,
  ): Promise<string[]> => {
    const file = path.join(base, shown)
    let before: string
    try {
      before = await fs.readFile(file, 'utf8')
    } catch {
      // Not on disk (a sparse checkout, a broken link): nothing to move.
      return []
    }
    const pin = kind === 'workflow' ? pinWorkflow : pinManifest
    const linked = throughLink(base, file)
    const allowed = mayMove(before)
    const moved: string[] = []
    const after = before
      .split('\n')
      .map((line, i) => {
        const next = pin(line, version)
        const refused =
          next === line
            ? null
            : linked
              ? 'a symbolic link, not written through'
              : allowed(i, line)
                ? null
                : 'may be another zbc project’s'
        const kept = refused ? line : next
        const why = refused ?? owed(kept, version, kind, pinned)
        if (why) moves.left.push(shownAt(shown, i + 1, line, why))
        if (kept !== line) moved.push(line)
        return kept
      })
      .join('\n')
    if (moved.length === 0) return []
    await fs.writeFile(file, after)
    moves.moved.push(`${shown}: @zabaca/zbc pinned to ${version}`)
    return moved
  }

  for (const file of lines(projectRoot, ['ls-files', '-z'])) {
    if (path.basename(file) !== 'package.json' || skipped(file)) continue
    const full = mine === '' ? file : `${mine}/${file}`
    const nested = others.some(
      (dir) =>
        dir !== '' && full.startsWith(`${dir}/`) && (mine === '' || dir.startsWith(`${mine}/`)),
    )
    // A script that changes folder may run another project's CLI.
    await rewrite(projectRoot, file, 'script', () => (_, line) => {
      if (nested) return false
      return others.length === 0 || !line.match(MOVES)
    })
  }
  // GitHub reads workflows and local actions from the repository's top level only.
  const replaced: string[] = []
  for (const file of lines(top, ['ls-files', '-z', '--', '.github/workflows', '.github/actions'])) {
    if (!/\.ya?ml$/.test(file)) continue
    const moved = await rewrite(top, file, 'workflow', (text) =>
      mineOf(text, mine, others, folders),
    )
    for (const line of moved) replaced.push(...callsOn(line))
  }

  // A project's own test may compare a workflow with the call as it was.
  if (replaced.length > 0) {
    moves.quoted = grep(projectRoot, '@zabaca/zbc', ['*.test.*', ':(exclude)vendor'])
      .filter(
        ({ text }) =>
          !COMMENT.test(text) &&
          callsOn(text).some((quote) => replaced.some((call) => call.startsWith(quote))),
      )
      .map(({ file, line, text }) => `${file}:${line}  ${text.slice(0, 120)}`)
  }
  const elsewhere = grep(projectRoot, '@zabaca/zbc', [
    '.',
    ':(exclude)*.md',
    ':(exclude)*.test.*',
    ':(exclude)*lock*',
    ':(exclude)*package.json',
    ':(exclude)vendor',
    ':(exclude).github/workflows',
    ':(exclude).github/actions',
    ':(exclude).zbc-vendor.json',
  ])
  for (const { file, line, text } of elsewhere) {
    const deploys = /(\.sh$|(^|\/)(\.circleci\/|\.gitlab-ci\.yml$|Makefile$))/.test(file)
    const why = owed(text, version, deploys ? 'script' : 'code', pinned)
    if (why) moves.left.push(shownAt(file, line, text, why))
  }
  return moves
}
