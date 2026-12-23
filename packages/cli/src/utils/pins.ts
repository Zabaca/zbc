import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { spawnSync } from 'node:child_process'
import { gitTopLevel } from './subtree'

/**
 * The CLI version a project runs. A project that names none runs whatever npm
 * serves that day, so a release reaches its unattended deploys by itself, ahead
 * of the engine it vendored. `zbc init` writes the pin and `zbc update` moves it
 * with the engine.
 */

const VERSION = String.raw`\d+\.\d+\.\d+(?:-[\w.]+)?`

export interface PinMoves {
  /** `file: what changed`, one per file rewritten. */
  moved: string[]
  /** `file:line  text` for another version named where zbc does not rewrite. */
  elsewhere: string[]
}

/** A workflow's text with every call to the CLI on `version`. Comment lines are left as they are. */
export function pinWorkflow(text: string, version: string): string {
  return text
    .split('\n')
    .map((line) =>
      line.trimStart().startsWith('#')
        ? line
        : line
            .replace(new RegExp(`(@zabaca/zbc@)${VERSION}`, 'g'), `$1${version}`)
            .replace(
              /(\b(?:bunx|npx)(?: --bun| --yes| -y)? @zabaca\/zbc)(?=\s|$|["'])/g,
              `$1@${version}`,
            ),
    )
    .join('\n')
}

/** A package.json's text with every exact pin of the CLI on `version`. A range is left. */
export function pinManifest(text: string, version: string): string {
  return text
    .replace(new RegExp(`("@zabaca/zbc"\\s*:\\s*")${VERSION}(")`, 'g'), `$1${version}$2`)
    .replace(new RegExp(`(@zabaca/zbc@)${VERSION}`, 'g'), `$1${version}`)
}

function lines(cwd: string, args: string[]): string[] {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  // `git grep` exits 1 on no match, which is an empty list here.
  return res.error ? [] : res.stdout.split(args.includes('-z') ? '\0' : '\n').filter(Boolean)
}

const skipped = (file: string) => /(^|\/)(vendor|node_modules)\//.test(file)

export async function movePins(projectRoot: string, version: string): Promise<PinMoves> {
  const moves: PinMoves = { moved: [], elsewhere: [] }
  const rewrite = async (file: string, shown: string, pin: typeof pinManifest) => {
    const before = await fs.readFile(file, 'utf8')
    const after = pin(before, version)
    if (after === before) return
    await fs.writeFile(file, after)
    moves.moved.push(`${shown}: @zabaca/zbc pinned to ${version}`)
  }

  for (const file of lines(projectRoot, ['ls-files', '-z'])) {
    if (path.basename(file) !== 'package.json' || skipped(file)) continue
    await rewrite(path.join(projectRoot, file), file, pinManifest)
  }
  // GitHub reads workflows from the repository's top level only, wherever the project is.
  const top = gitTopLevel(projectRoot) ?? projectRoot
  for (const file of lines(top, ['ls-files', '-z', '--', '.github/workflows'])) {
    if (!/\.ya?ml$/.test(file)) continue
    await rewrite(path.join(top, file), file, pinWorkflow)
  }

  const found = lines(projectRoot, [
    'grep',
    '-n',
    '-I',
    '-E',
    String.raw`@zabaca/zbc@[0-9]+\.[0-9]+\.[0-9]+`,
    '--',
    '.',
    ':(exclude)*.md',
    ':(exclude)*.test.*',
    ':(exclude)*lock*',
    ':(exclude)*package.json',
    ':(exclude)vendor',
    ':(exclude).github/workflows',
    ':(exclude).zbc-vendor.json',
  ])
  for (const hit of found) {
    const named = [...hit.matchAll(new RegExp(`@zabaca/zbc@(${VERSION})`, 'g'))]
    if (named.every((m) => m[1] === version)) continue
    const [file, line, ...rest] = hit.split(':')
    moves.elsewhere.push(`${file}:${line}  ${rest.join(':').trim().slice(0, 120)}`)
  }
  return moves
}
