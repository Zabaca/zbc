#!/usr/bin/env bun
/**
 * Which production instances does a push actually touch?
 *
 * `zbc apply production` ran on every push to main with no filter at all — a
 * README-only commit redeployed every Worker, rolled two Containers and hit
 * the Cloudflare API for a zone with two dozen DNS records. This narrows that
 * to the instances whose inputs changed, and prints either their names or the
 * word `ALL`.
 *
 * **It is built to fail toward ALL, and that direction is the whole design.**
 * The cost of a needless apply is a slow job; the cost of a missed one is a
 * merged change that silently never deployed, discovered whenever someone next
 * looks. So a changed file that this cannot confidently attribute to an
 * instance — a new package, a moved directory, anything the map below does not
 * know — widens the run instead of being dropped. Only two categories narrow
 * it: files owned by a specific instance, and files on an explicit inert list.
 *
 * `--declared --between <before> <after>`, what production.yml asks after a
 * push, also leaves out a declaration in which only comments or spacing changed.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { ModuleInstance } from '../packages/cli/templates/infra/src/types'

/** One instance, flattened to the paths whose contents decide its deployed state. */
export interface InstancePaths {
  name: string
  /** Names of the instances it imports — the edges the closure walks backwards. */
  imports: string[]
  /** Repo-relative path prefixes this instance owns. */
  paths: string[]
  /**
   * The files that are its own declaration: its file in the environment, and
   * the wrangler config its `workdir` may hold.
   */
  declaration?: string[]
}

export type Affected =
  | { kind: 'all'; reason: string }
  | { kind: 'scoped'; instances: string[] }
  | { kind: 'none' }

/**
 * Paths that feed every instance, so a change to one can only mean ALL.
 *
 * `packages/cli/src/` is the engine: it decides the order the graph converges
 * in, which imports resolve and which secrets a module can see. `templates/
 * infra/src/` is `defineModule` and the ApplyContext every module is handed.
 * The rest are the inputs a build reads no matter which package it builds.
 */
const GLOBAL_PATHS = [
  'packages/cli/src/',
  'packages/cli/templates/infra/src/',
  'packages/infra/src/',
  'package.json',
  'bun.lock',
  'tsconfig.json',
  'zbc.config.ts',
  '.sops.yaml',
  '.github/workflows/production.yml',
]

/**
 * Paths that cannot change what is deployed, so a change to one narrows the run
 * rather than widening it.
 *
 * Prose and board state are obvious. Test files are here on a sharper claim: a
 * deployed artifact never imports one — wrangler bundles from an entrypoint,
 * and no entrypoint reaches a `.test.ts`. If that ever stops being true the
 * failure is a missed deploy, which is the expensive direction, so this entry
 * is the one to remove first if anything here is ever in doubt.
 */
const INERT_PATHS = [
  'docs/',
  '.claude/',
  '.agents/',
  '.github/',
  '.vscode/',
  'lefthook.yml',
  // The CLI manifest, and this one earns its own sentence because leaving it
  // out made the whole filter a no-op: nearly every PR bumps the version there,
  // so treating it as unmapped answered ALL for all three of the merges this
  // was first tested against. The field that matters for a deploy is
  // `dependencies` — a module's apply imports them — and a change to those
  // always moves `bun.lock`, which is global above. What is left is the version
  // and the scripts, neither of which any instance reads.
  'packages/cli/package.json',
]
const INERT_SUFFIXES = ['.md', '.test.ts', '.e2e.test.ts']

const under = (file: string, prefix: string): boolean =>
  prefix.endsWith('/') ? file.startsWith(prefix) : file === prefix

/** The graph half: pure over the flattened map, so the rules above are testable. */
export function affectedInstances(changed: string[], instances: InstancePaths[]): Affected {
  // An empty file list is almost always a diff that failed to compute, not a
  // push that changed nothing — and a push that changed nothing does not reach
  // this script. Treat it as unknown.
  if (changed.length === 0) return { kind: 'all', reason: 'no changed files were reported' }

  const owners = new Set<string>()

  for (const file of changed) {
    const global = GLOBAL_PATHS.find((p) => under(file, p))
    if (global) return { kind: 'all', reason: `${file} is a shared input (${global})` }

    if (INERT_PATHS.some((p) => under(file, p))) continue
    if (INERT_SUFFIXES.some((s) => file.endsWith(s))) continue

    const matched = instances.filter((inst) => inst.paths.some((p) => under(file, p)))
    if (matched.length === 0) {
      return { kind: 'all', reason: `${file} maps to no instance` }
    }
    for (const inst of matched) owners.add(inst.name)
  }

  if (owners.size === 0) return { kind: 'none' }

  // Walk the edges backwards. A dependency's outputs are wired into its
  // dependents (`walgit-public` reads its bucket name out of
  // `walgit-public-wal`), so a changed dependency has to redeploy everything
  // that reads it, not just itself.
  const importers = new Map<string, string[]>()
  for (const inst of instances) {
    for (const dep of inst.imports) {
      importers.set(dep, [...(importers.get(dep) ?? []), inst.name])
    }
  }

  const closure = new Set<string>()
  const queue = Array.from(owners)
  while (queue.length > 0) {
    const name = queue.shift()!
    if (closure.has(name)) continue
    closure.add(name)
    for (const dependent of importers.get(name) ?? []) queue.push(dependent)
  }

  return { kind: 'scoped', instances: Array.from(closure).toSorted() }
}

export type Declared =
  | { kind: 'declared'; instances: string[] }
  /** Changed files that are no instance's declaration: a person applies these. */
  | { kind: 'by-hand'; files: string[] }

/**
 * Whose own declaration did a push change? The narrow question beside
 * `affectedInstances`: no importer and no module counts, and where it cannot
 * say, it hands the change to a person instead of widening it. Prose and tests
 * declare nothing, and neither does a declaration that `onlyWords` says changed
 * in its comments or spacing alone.
 */
export function declaredInstances(
  changed: string[],
  instances: InstancePaths[],
  onlyWords: (file: string) => boolean = () => false,
): Declared {
  const owners = new Set<string>()
  const strangers: string[] = []
  for (const file of changed) {
    if (INERT_SUFFIXES.some((s) => file.endsWith(s))) continue
    const matched = instances.filter((inst) => inst.declaration?.includes(file))
    if (matched.length === 0) strangers.push(file)
    else if (!onlyWords(file)) for (const inst of matched) owners.add(inst.name)
  }
  return strangers.length > 0
    ? { kind: 'by-hand', files: strangers }
    : { kind: 'declared', instances: Array.from(owners).toSorted() }
}

const compiler = new Bun.Transpiler({
  loader: 'ts',
  minifyWhitespace: true,
  // Either would leave out code that was written, and hide a change of it.
  trimUnusedImports: false,
  deadCodeElimination: false,
})

/** The code without its comments and spacing, or nothing where that cannot be told. */
function bare(file: string, source: string): string | undefined {
  // Compiling a macro's import runs it, and nothing here is to be run.
  if (/macro|\\[ux]/.test(source)) return undefined
  try {
    if (file.endsWith('.ts')) return compiler.transformSync(source)
    if (!/\.jsonc?$/.test(file)) return undefined
    // Each refuses what the other lets by: JavaScript that is no JSON, and words
    // after the end of the JSON.
    Bun.JSONC.parse(source)
    return compiler.transformSync(`export default (\n${source}\n)`)
  } catch {
    return undefined
  }
}

/** Are these two texts of `file` the same but for comments and spacing? */
export function onlyWordsDiffer(file: string, before: string, after: string): boolean {
  const was = bare(file, before)
  return was !== undefined && was === bare(file, after)
}

/** The same of a file at two commits. A file that one of them lacks is not. */
export function onlyWordsChanged(
  repoRoot: string,
  before: string,
  after: string,
  file: string,
): boolean {
  const at = (commit: string): string | undefined => {
    const shown = Bun.spawnSync(['git', 'cat-file', 'blob', `${commit}:${file}`], { cwd: repoRoot })
    return shown.success ? shown.stdout.toString() : undefined
  }
  const was = at(before)
  const is = at(after)
  return was !== undefined && is !== undefined && onlyWordsDiffer(file, was, is)
}

/**
 * The I/O half: read an environment directory into the flattened map above.
 *
 * `workdir` is realpath'd because a package an instance names can be a symlink
 * (`packages/secret-relay`, say, points into
 * `packages/cli/templates/apps/`), which is where git reports the change. A map
 * built on the symlink path would match nothing a push ever contains, and this
 * script would answer ALL forever without anyone noticing it had stopped
 * working.
 */
export async function readEnvironment(
  projectRoot: string,
  envDir: string,
): Promise<InstancePaths[]> {
  const glob = new Bun.Glob('*.ts')
  const files = Array.from(glob.scanSync({ cwd: envDir })).toSorted()
  const relEnvDir = path.relative(projectRoot, envDir)
  const instances: InstancePaths[] = []

  for (const file of files) {
    const absolutePath = path.resolve(envDir, file)
    const mod = await import(absolutePath).catch((err) => {
      throw new Error(`${file} could not be loaded: ${(err as Error).message}`)
    })
    const instance: ModuleInstance = mod.default

    const declaration = [path.posix.join(relEnvDir, file)]
    const paths = [declaration[0]!, `packages/cli/templates/infra/modules/${instance.moduleName}/`]

    const workdir = (instance.config as { workdir?: string }).workdir
    if (workdir) {
      const real = fs.realpathSync(path.resolve(projectRoot, workdir))
      const relative = path.relative(projectRoot, real)
      paths.push(`${relative}/`)
      for (const each of ['wrangler.jsonc', 'wrangler.json', 'wrangler.toml']) {
        declaration.push(path.posix.join(relative, each))
      }
    }

    instances.push({
      name: instance.name,
      imports: instance.imports.map((dep) => dep.name),
      paths,
      declaration,
    })
  }

  return instances
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const declaredOnly = args[0] === '--declared'
  const rest = declaredOnly ? args.slice(1) : args
  const between = declaredOnly && rest[0] === '--between' ? rest.splice(0, 3).slice(1) : undefined
  const [env, ...changed] = rest
  if (!env) {
    console.error(
      'usage: affected-instances.ts [--declared [--between <before> <after>]] <env> <changed file>...',
    )
    process.exit(2)
  }

  const projectRoot = path.resolve(import.meta.dir, '..')
  const envDir = path.join(projectRoot, 'packages', 'infra', 'environments', env)

  // No fallback here: a file that does not load is an error, not ALL.
  if (declaredOnly) {
    const instances = await readEnvironment(projectRoot, envDir).catch((err) => {
      console.error((err as Error).message)
      process.exit(1)
    })
    const [before, after] = between ?? []
    const found = declaredInstances(
      changed,
      instances,
      (file) => !!before && !!after && onlyWordsChanged(projectRoot, before, after, file),
    )
    if (found.kind === 'by-hand') {
      console.error(
        `${found.files.join(', ')}: no instance's own declaration, so this one is applied by hand`,
      )
      process.exit(1)
    }
    console.log(found.instances.join(','))
    process.exit(0)
  }

  let result: Affected
  try {
    result = affectedInstances(changed, await readEnvironment(projectRoot, envDir))
  } catch (error) {
    // The environment failed to load — which `zbc apply` is about to report far
    // better than this script can. Hand it the full run and let it be the one
    // that says why.
    console.error(`could not read ${env}: ${error instanceof Error ? error.message : error}`)
    result = { kind: 'all', reason: 'the environment could not be read' }
  }

  if (result.kind === 'all') console.error(`ALL — ${result.reason}`)
  if (result.kind === 'none') console.error('nothing deployable changed')
  console.log(
    result.kind === 'all' ? 'ALL' : result.kind === 'none' ? '' : result.instances.join(','),
  )
}
