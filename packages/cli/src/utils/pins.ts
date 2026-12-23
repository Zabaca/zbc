import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { spawnSync } from 'node:child_process'
import { gitTopLevel, projectSubdir } from './subtree'
import { throughLink } from './update-guard'
import { compareVersions } from './vendor-stamp'

/**
 * The CLI version a project runs. A project that names none runs whatever npm
 * serves that day, so a release reaches its unattended deploys by itself, ahead
 * of the engine it vendored. `zbc init` writes the pin and `zbc update` moves it
 * with the engine. A pin is never moved back, never written through a link, and
 * a workflow that may be another project's is not touched.
 */

const VERSION = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?`
const EXACT = new RegExp(`^${VERSION}$`)
const RUNNER = String.raw`\b(?:bunx|bun x|npx|pnpm dlx|yarn dlx)(?: --bun| --yes| -y)* @zabaca\/zbc`
const COMMENT = /^\s*(#|\/\/|\*|\/\*)/
/** A version, range or tag, as opposed to a placeholder in a message (`@<version>`, `@${v}`). */
const SPECIFIER = /^([\^~=*]|[<>]=?\s*\d|v?\d|(latest|next|beta)$)/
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

/** Why a line that names the CLI is not on `version`, or null when nothing is owed. */
function owed(line: string, version: string, workflow: boolean): string | null {
  if (COMMENT.test(line)) return null
  const dependency = /"@zabaca\/zbc"\s*:\s*"([^"]+)"/.exec(line)?.[1]
  if (dependency !== undefined && !/^(workspace|file|link):/.test(dependency)) {
    if (dependency === version) return null
    if (!EXACT.test(dependency)) return 'not an exact version'
    return newer(dependency, version) ? 'newer than this CLI' : 'another version'
  }
  for (const match of line.matchAll(/@zabaca\/zbc(?![\w-])(@([^\s"'`);|&\\]+))?/g)) {
    const spec = match[2]
    if (UPDATE_CALL.test(line.slice(match.index + '@zabaca/zbc'.length))) continue
    if (spec === undefined) {
      // Outside a workflow an unnamed call runs the version the project installed.
      if (workflow) return 'names no version, in a form zbc does not rewrite'
    } else if (!SPECIFIER.test(spec)) continue
    else if (!EXACT.test(spec)) return 'not an exact version'
    else if (spec !== version) {
      return newer(spec, version) ? 'newer than this CLI' : 'another version'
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

/** Whether a workflow sends a command into `dir`. */
const entersFolder = (text: string, dir: string) =>
  new RegExp(
    `(?:working-directory:\\s*|--cwd[= ]|\\bcd\\s+)["']?(?:\\./)?${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.-])`,
  ).test(text)

/**
 * Whether a workflow is this project's, in a repository that holds others: the
 * folders it enters say so, and one that enters none runs at the top.
 */
function ownWorkflow(text: string, mine: string, others: string[]): boolean {
  if (others.length === 0) return true
  const entered = [mine, ...others].filter((dir) => dir !== '' && entersFolder(text, dir))
  const deepest = entered.filter((dir) => !entered.some((other) => other.startsWith(`${dir}/`)))
  return mine === '' ? deepest.length === 0 : deepest.length === 1 && deepest[0] === mine
}

export async function movePins(projectRoot: string, version: string): Promise<PinMoves> {
  const moves: PinMoves = { moved: [], left: [], quoted: [] }
  const top = gitTopLevel(projectRoot) ?? projectRoot
  const mine = projectSubdir(projectRoot)
  const others = otherProjects(top, mine)

  /** Rewrite one file, or say why not. Returns the text it had when it was rewritten. */
  const rewrite = async (
    base: string,
    shown: string,
    workflow: boolean,
    foreign: (text: string) => boolean,
  ): Promise<string | null> => {
    const file = path.join(base, shown)
    let before: string
    try {
      before = await fs.readFile(file, 'utf8')
    } catch {
      // Not on disk (a sparse checkout, a broken link): nothing to move.
      return null
    }
    const pin = workflow ? pinWorkflow : pinManifest
    const after = pin(before, version)
    const refused = throughLink(base, file)
      ? 'a symbolic link, not written through'
      : foreign(before)
        ? 'may be another zbc project’s'
        : null
    const kept = refused ? before : after
    for (const [i, line] of kept.split('\n').entries()) {
      const why = refused && pin(line, version) !== line ? refused : owed(line, version, workflow)
      if (why) moves.left.push(shownAt(shown, i + 1, line, why))
    }
    if (kept === before) return null
    await fs.writeFile(file, after)
    moves.moved.push(`${shown}: @zabaca/zbc pinned to ${version}`)
    return before
  }

  for (const file of lines(projectRoot, ['ls-files', '-z'])) {
    if (path.basename(file) !== 'package.json' || skipped(file)) continue
    const full = mine === '' ? file : `${mine}/${file}`
    const nested = others.some(
      (dir) =>
        dir !== '' && full.startsWith(`${dir}/`) && (mine === '' || dir.startsWith(`${mine}/`)),
    )
    await rewrite(projectRoot, file, false, () => nested)
  }
  // GitHub reads workflows and local actions from the repository's top level only.
  const replaced: string[] = []
  for (const file of lines(top, ['ls-files', '-z', '--', '.github/workflows', '.github/actions'])) {
    if (!/\.ya?ml$/.test(file)) continue
    const before = await rewrite(top, file, true, (text) => !ownWorkflow(text, mine, others))
    for (const line of before?.split('\n') ?? []) {
      if (pinWorkflow(line, version) !== line) replaced.push(...callsOn(line))
    }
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
  const elsewhere = grep(projectRoot, '@zabaca/zbc@', [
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
    const why = owed(text, version, false)
    if (why) moves.left.push(shownAt(file, line, text, why))
  }
  return moves
}
