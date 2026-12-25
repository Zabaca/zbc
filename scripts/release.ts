#!/usr/bin/env bun
// What a run of `.github/workflows/publish-npm.yml` has left to release.
//
// A release is a raised `version` on main. This reads that version, the tags
// here and in zbc-core, and what npm has, and says for each package which parts
// are still missing: the release tag, the zbc-core tag, the npm upload. It
// reads and never writes; the workflow's jobs do the rest.
//
// It answers from what exists, not from what the last push changed, so a tag or
// an upload that a run did not reach is made by any later run, and nothing is
// done twice. Once the release tag exists, every later part is built from the
// tagged commit. (The website is not asked about: the workflow's own matter.)

import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'

/** Public, so reading its tags needs no key. */
const CORE_REMOTE = 'https://github.com/Zabaca/zbc-core.git'

export interface Package {
  slug: 'zbc' | 'agent'
  name: string
  dir: string
  /** The release tag here is this and the version. */
  tagPrefix: string
  /** For a package that also tags zbc-core. */
  coreTagPrefix?: string
}

export const ZBC: Package = {
  slug: 'zbc',
  name: '@zabaca/zbc',
  dir: 'packages/cli',
  tagPrefix: 'zbc-cli-v',
  coreTagPrefix: 'zbc-core-v',
}

export const AGENT: Package = {
  slug: 'agent',
  name: '@zabaca/agent',
  dir: 'packages/agent',
  tagPrefix: 'agent-v',
}

export interface State {
  /** `version` in the package's manifest. */
  version: string
  /** This repository's tags. */
  tags: string[]
  /** zbc-core's tags. */
  coreTags: string[]
  /** The versions npm lists. A version it holds for review is not among them. */
  published: string[]
}

export interface Run {
  sha: string
  onMain: boolean
  /** Go through a release of the next patch version; the workflow writes nothing. */
  dry: boolean
}

export interface Step {
  slug: Package['slug']
  name: string
  dir: string
  version: string
  releaseTag: string
  /** What the jobs that build check out: in full, as a branch would win over a
   *  tag of the same short name. */
  ref: string
  tag: boolean
  core: boolean
  publish: boolean
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/

function parse(version: string): [number, number, number] {
  const m = SEMVER.exec(version)
  if (!m) throw new Error(`not a version a release can have: ${JSON.stringify(version)}`)
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

function compare(a: string, b: string): number {
  const [x, y] = [parse(a), parse(b)]
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
}

/** The highest version tagged here or listed by npm. */
function highestReleased(pkg: Package, state: State): string | undefined {
  const tagged = state.tags
    .filter((tag) => tag.startsWith(pkg.tagPrefix))
    .map((tag) => tag.slice(pkg.tagPrefix.length))
  return [...tagged, ...state.published]
    .filter((version) => SEMVER.test(version))
    .toSorted(compare)
    .at(-1)
}

/** What is left to do for one package. Throws for a release that must not go. */
export function step(pkg: Package, state: State, run: Run): Step {
  const highest = highestReleased(pkg, state)
  let { version } = state
  parse(version)
  if (run.dry) {
    const [major, minor, patch] = parse(
      highest && compare(highest, version) > 0 ? highest : version,
    )
    version = `${major}.${minor}.${patch + 1}`
  }

  const releaseTag = `${pkg.tagPrefix}${version}`
  const tagged = state.tags.includes(releaseTag)
  const onNpm = state.published.includes(version)
  const coreTagged = pkg.coreTagPrefix
    ? state.coreTags.includes(`${pkg.coreTagPrefix}${version}`)
    : undefined
  const done: Step = {
    slug: pkg.slug,
    name: pkg.name,
    dir: pkg.dir,
    version,
    releaseTag,
    ref: `refs/tags/${releaseTag}`,
    tag: false,
    core: false,
    publish: false,
  }

  // Published and never tagged: released before this package was tagged. No
  // commit is known to be that release, so none is given its name.
  if (onNpm && !tagged) return done
  const next = { ...done, tag: !tagged, core: coreTagged === false, publish: !onNpm }
  if (!next.tag && !next.core && !next.publish) return done

  if (!run.onMain && !run.dry) {
    throw new Error(`${pkg.name} ${version} is not released, and a release is made from main only`)
  }
  if (highest && compare(version, highest) < 0) {
    throw new Error(
      `${pkg.name} ${version} is lower than ${highest}, which is released: raise the version`,
    )
  }
  if (next.tag && coreTagged) {
    throw new Error(
      `zbc-core already has ${pkg.coreTagPrefix}${version} and no ${releaseTag} here names the ` +
        'commit it came from: raise the version',
    )
  }
  // A dry run pushes no tag, so there is none to check out.
  return run.dry ? { ...next, ref: run.sha } : next
}

/** The tag names in `git ls-remote --tags` output. */
export function tagNames(lsRemote: string): string[] {
  return lsRemote
    .split('\n')
    .map((line) => line.split('\trefs/tags/')[1])
    .filter((tag): tag is string => Boolean(tag) && !tag!.endsWith('^{}'))
}

/**
 * The versions npm lists for a package, from `npm view <name> versions --json`.
 *
 * A package npm has never seen has none. Any other failure stops the run: read
 * as "none", it would make an old release look like a new one and tag it.
 */
export function publishedVersions(view: () => string): string[] {
  let out: string
  try {
    out = view()
  } catch (error) {
    const { stdout, stderr } = error as { stdout?: unknown; stderr?: unknown }
    if (`${stdout}${stderr}`.includes('E404')) return []
    throw error
  }
  const parsed = JSON.parse(out) as string | string[]
  return Array.isArray(parsed) ? parsed : [parsed]
}

// ── the machine ───────────────────────────────────────────────────────────

const read = (command: string, args: string[]) =>
  execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

const git = (...args: string[]) => read('git', args).trim()

function readState(pkg: Package): State {
  return {
    version: JSON.parse(readFileSync(`${pkg.dir}/package.json`, 'utf8')).version,
    tags: tagNames(git('ls-remote', '--tags', 'origin')),
    coreTags: tagNames(git('ls-remote', '--tags', CORE_REMOTE)),
    published: publishedVersions(() => read('npm', ['view', pkg.name, 'versions', '--json'])),
  }
}

/** Commits to a package since its release, or since its version last moved. */
function unreleased(pkg: Package, release: Step, state: State): string[] {
  const since = state.tags.includes(release.releaseTag)
    ? release.releaseTag
    : git('log', '-1', '--format=%H', '-G"version":', '--', `${pkg.dir}/package.json`)
  return git('log', '--format=%h %s', `${since}..HEAD`, '--', `${pkg.dir}/`)
    .split('\n')
    .filter(Boolean)
}

if (import.meta.main) {
  const run: Run = {
    sha: process.env.GITHUB_SHA ?? git('rev-parse', 'HEAD'),
    onMain: process.env.GITHUB_REF === 'refs/heads/main',
    dry: process.env.DRY_RUN === 'true',
  }
  const outputs: string[] = []
  const summary: string[] = run.dry ? ['Dry run: nothing is published, tagged or deployed.'] : []
  const publish: Step[] = []

  for (const pkg of [ZBC, AGENT]) {
    const state = readState(pkg)
    const next = step(pkg, state, run)
    outputs.push(`${pkg.slug}=${JSON.stringify(next)}`)
    if (next.publish) publish.push(next)

    const parts = [
      next.tag && `tag ${next.releaseTag}`,
      next.core && `tag ${pkg.coreTagPrefix}${next.version}`,
      next.publish && 'publish to npm',
    ].filter(Boolean)
    summary.push(
      parts.length
        ? `${pkg.name} ${next.version}: ${parts.join(', ')}`
        : `${pkg.name} ${next.version}: nothing to release`,
    )

    // A change that lands without a version reaches nobody: say so every time.
    const waiting = next.tag ? [] : unreleased(pkg, next, state)
    if (waiting.length) {
      const said = `${waiting.length} commit(s) under ${pkg.dir}/ are in no release of ${pkg.name}`
      console.log(`::notice::${said}`)
      summary.push(said, ...waiting.map((commit) => `    ${commit}`))
    }
  }
  outputs.push(`publish=${JSON.stringify(publish)}`)

  console.log([...summary, '', ...outputs].join('\n'))
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${outputs.join('\n')}\n`)
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary.join('\n\n')}\n`)
  }
}
