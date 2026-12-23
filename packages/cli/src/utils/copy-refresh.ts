import type { Dirent } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { copyTemplateDir, templatesRoot } from './copy-template'
import { supersededConfig } from './superseded-config'
import {
  loadTemplateHistory,
  noPrints,
  printsOf,
  published,
  type Prints,
  type TemplateHistory,
} from './template-history'
import { throughLink } from './update-guard'

/**
 * Copy mode's update path. The CLI already carries the templates it scaffolds,
 * so `zbc update` in a copy-mode project can re-lay them over what is there —
 * the engine `src/`, plus every built-in module the project already added.
 *
 * Two things it must never do: pull in built-in modules the project did not
 * ask for, and touch what the consumer wrote. The first falls out of "refresh
 * what is present and bundled". The second cannot be read off a name: a
 * directory called `d1` may hold our module at an older vintage, our module
 * with the consumer's edits, or a `d1` the consumer wrote before ours existed.
 * So every file is asked whether any version of ours ever read like it
 * (`template-history.ts`), and only a file that did is replaced or removed.
 *
 * - A module of ours that a refreshed one imports and the project lacks is
 *   added: without it the refreshed module does not load.
 * - A module with a file at one of our paths that matches no version of ours
 *   is the consumer's: it is kept whole and named. Half a refresh would leave
 *   their `index.ts` beside our new `registry.json`.
 * - The engine cannot be kept in part, since its files import each other: an
 *   edited engine file stops the update before anything is written.
 * - `overwriteEngine` takes ours for the engine; `overwriteModules` for the
 *   modules as well.
 * - A file at a path we never shipped, with content we never shipped, is the
 *   consumer's own and is never deleted, flag or no flag.
 *
 * It overlays *and prunes*: a file of ours that upstream renamed away would
 * otherwise stay importable beside its replacement, which is a project running
 * two engine vintages at once with nothing to show for it.
 */

export interface RefreshOptions {
  /** Replace engine files the consumer edited with ours. */
  overwriteEngine?: boolean
  /** Replace built-in-named modules the consumer edited or wrote with ours: all of them, or the ones named. */
  overwriteModules?: boolean | string[]
  /** The release the copy was vendored from, when the project's stamp says. */
  vendored?: string
  /** The fingerprints of every past revision; the shipped list by default. */
  history?: TemplateHistory
}

export interface RefreshResult {
  /** Paths (project-relative) refreshed from the bundled templates. */
  refreshed: string[]
  /** Files deleted because this CLI no longer ships them at that path. */
  removed: string[]
  /** Paths left alone, with why — symlinks, mostly. */
  skipped: { path: string; reason: string }[]
  /** Built-in-named modules left whole because these files match no version of ours. */
  kept: { path: string; files: string[] }[]
  /** Files of the consumer's own, beside ours in a refreshed directory, left where they are. */
  own: string[]
  /**
   * Engine files the consumer edited. When this is not empty nothing was
   * written at all: the caller stops and says how to proceed.
   */
  editedEngine: string[]
  /** Why `config.ts`, when it is one of them, could not be replaced. */
  configStop?: string
  /** Libraries added because a refreshed module imports them and the project had none. */
  added: string[]
  /**
   * Engine files with the project's edit that the refreshed version already
   * says, and the comments of the project's that went with the edit.
   */
  superseded: { path: string; comments: string[] }[]
  /** Files with the project's edit that a flag had replaced. */
  overwritten: string[]
  /** Paths left as they are because writing them would write through a symbolic link. */
  linked: string[]
  /**
   * Dependencies a refreshed module declares that packages/infra does not have.
   * Reported rather than installed: `zbc update` must not reach the network on
   * a consumer's behalf, and a missing one is a module-resolution failure at
   * the next apply, so it has to be said out loud.
   */
  missingDependencies: Record<string, string>
}

async function isSymlink(target: string): Promise<boolean> {
  try {
    return (await fs.lstat(target)).isSymbolicLink()
  } catch {
    return false
  }
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.stat(target)
    return true
  } catch {
    return false
  }
}

/** Relative file paths under root, ignoring dotfiles and nested .git. */
async function walk(root: string, base = ''): Promise<string[]> {
  // `Dirent[]`, not `Awaited<ReturnType<typeof fs.readdir>>`: `readdir` is
  // overloaded, and `ReturnType` resolves to the LAST overload — the
  // `encoding: 'buffer'` one — so that spelling types `entry.name` as a Buffer
  // and every use of it as a string fails.
  let entries: Dirent[]
  try {
    entries = await fs.readdir(path.join(root, base), { withFileTypes: true })
  } catch {
    return []
  }
  const out: string[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const rel = base ? `${base}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...(await walk(root, rel)))
    else if (entry.isFile()) out.push(rel)
  }
  return out
}

interface Reading {
  /** At one of our paths, but no version of ours read like this: the consumer's edit. */
  edited: string[]
  /** Ours, at a path this CLI no longer ships: renamed or dropped upstream. */
  renamedAway: string[]
  /** Not at one of our paths and never ours: the consumer's own file. */
  own: string[]
}

/** Sort what is in `destDir` against what `srcDir` ships and what we have ever shipped. */
async function read(srcDir: string, destDir: string, known: Prints): Promise<Reading> {
  const upstream = new Set((await walk(srcDir)).filter((f) => !f.endsWith('.test.ts')))
  const reading: Reading = { edited: [], renamedAway: [], own: [] }
  for (const rel of await walk(destDir)) {
    if (rel.endsWith('.test.ts')) continue
    const content = await fs.readFile(path.join(destDir, rel), 'utf8')
    let ours = published(content, rel, known)
    if (upstream.has(rel)) {
      // Whatever the list says, a file equal to the one about to replace it is ours.
      ours ||= published(
        content,
        rel,
        printsOf(await fs.readFile(path.join(srcDir, rel), 'utf8'), rel),
      )
      if (!ours) reading.edited.push(rel)
    } else if (ours) reading.renamedAway.push(rel)
    else reading.own.push(rel)
  }
  return reading
}

/**
 * Overlay `src` onto `dest`, then delete the files of ours the template tree
 * no longer has. Test files are excluded both ways — the published CLI drops
 * them, so their absence upstream is not a rename.
 */
async function relayDir(
  srcDir: string,
  destDir: string,
  reading: Reading,
  leave: (destPath: string) => boolean,
): Promise<string[]> {
  await copyTemplateDir(srcDir, destDir, {
    skipIfExists: false,
    excludeTests: true,
    quiet: true,
    leave,
  })
  for (const rel of reading.renamedAway) await fs.rm(path.join(destDir, rel))
  return reading.renamedAway
}

interface RegistryDeps {
  modules?: string[]
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

async function declaredDependencies(moduleDir: string): Promise<Record<string, string>> {
  const file = Bun.file(path.join(moduleDir, 'registry.json'))
  if (!(await file.exists())) return {}
  try {
    const registry = (await file.json()) as RegistryDeps
    return {
      ...registry.dependencies,
      ...registry.devDependencies,
      ...registry.optionalDependencies,
    }
  } catch {
    return {}
  }
}

/** The sibling modules a module's code imports as `../<name>` (its manifest's `modules`). */
async function declaredModules(moduleDir: string): Promise<string[]> {
  const file = Bun.file(path.join(moduleDir, 'registry.json'))
  if (!(await file.exists())) return []
  try {
    return ((await file.json()) as RegistryDeps).modules ?? []
  } catch {
    return []
  }
}

async function installedDependencies(infraDir: string): Promise<Set<string>> {
  const file = Bun.file(path.join(infraDir, 'package.json'))
  if (!(await file.exists())) return new Set()
  try {
    const pkg = (await file.json()) as RegistryDeps
    return new Set(
      Object.keys({
        ...pkg.dependencies,
        ...pkg.devDependencies,
        ...pkg.optionalDependencies,
      }),
    )
  } catch {
    return new Set()
  }
}

export async function refreshCopiedTemplates(
  projectRoot: string,
  options: RefreshOptions = {},
): Promise<RefreshResult> {
  const tplInfra = path.join(templatesRoot(), 'infra')
  const infraDir = path.join(projectRoot, 'packages/infra')
  const history = options.history ?? loadTemplateHistory()
  const result: RefreshResult = {
    refreshed: [],
    removed: [],
    skipped: [],
    kept: [],
    own: [],
    editedEngine: [],
    added: [],
    superseded: [],
    overwritten: [],
    linked: [],
    missingDependencies: {},
  }
  // A link inside a copy points at something else of the project's.
  const leave = (destPath: string) => {
    if (!throughLink(projectRoot, destPath)) return false
    result.linked.push(path.relative(projectRoot, destPath).split(path.sep).join('/'))
    return true
  }

  // Read the engine before writing anything: an edit there stops the whole
  // update, and a stop that has already rewritten three modules is not one.
  const engineSrc = path.join(tplInfra, 'src')
  const engineDest = path.join(infraDir, 'src')
  let engine: Reading | undefined
  if (await isSymlink(engineDest)) {
    // This repo's own packages/infra/src is a symlink into the templates;
    // writing through it would edit the source of truth from a consumer command.
    result.skipped.push({ path: 'packages/infra/src', reason: 'symlink' })
  } else if (await exists(engineDest)) {
    engine = await read(engineSrc, engineDest, history.src)
    if (engine.edited.includes('config.ts')) {
      const [theirs, ours] = await Promise.all(
        [engineDest, engineSrc].map((dir) => fs.readFile(path.join(dir, 'config.ts'), 'utf8')),
      )
      const superseded = supersededConfig(theirs!, ours!, options.vendored)
      if ('stops' in superseded) result.configStop = superseded.stops
      else {
        engine.edited = engine.edited.filter((file) => file !== 'config.ts')
        result.superseded.push({
          path: 'packages/infra/src/config.ts',
          comments: superseded.comments,
        })
      }
    }
    if (engine.edited.length > 0 && !options.overwriteEngine) {
      result.editedEngine = engine.edited.map((f) => `packages/infra/src/${f}`)
      return result
    }
  }

  if (engine) {
    const removed = await relayDir(engineSrc, engineDest, engine, leave)
    result.overwritten.push(...engine.edited.map((f) => `packages/infra/src/${f}`))
    result.refreshed.push('packages/infra/src')
    result.removed.push(...removed.map((f) => `packages/infra/src/${f}`))
    result.own.push(...engine.own.map((f) => `packages/infra/src/${f}`))
  }

  const modulesDest = path.join(infraDir, 'modules')
  if (await isSymlink(modulesDest)) {
    result.skipped.push({ path: 'packages/infra/modules', reason: 'symlink' })
    return result
  }
  if (!(await exists(modulesDest))) return result

  const bundled = new Set(
    (await fs.readdir(path.join(tplInfra, 'modules'), { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name),
  )
  const installed = await installedDependencies(infraDir)
  const wanted = new Set<string>()

  for (const entry of await fs.readdir(modulesDest, { withFileTypes: true })) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const rel = `packages/infra/modules/${entry.name}`
    // A module under a name we do not ship is the consumer's by its name alone.
    if (!bundled.has(entry.name)) continue
    if (entry.isSymbolicLink()) {
      result.skipped.push({ path: rel, reason: 'symlink' })
      continue
    }
    const srcDir = path.join(tplInfra, 'modules', entry.name)
    const destDir = path.join(modulesDest, entry.name)
    const reading = await read(srcDir, destDir, history.modules[entry.name] ?? noPrints())
    const overwrite = Array.isArray(options.overwriteModules)
      ? options.overwriteModules.includes(entry.name)
      : options.overwriteModules === true
    if (reading.edited.length > 0 && !overwrite) {
      result.kept.push({ path: rel, files: reading.edited })
      continue
    }
    const removed = await relayDir(srcDir, destDir, reading, leave)
    result.overwritten.push(...reading.edited.map((f) => `${rel}/${f}`))
    result.refreshed.push(rel)
    result.removed.push(...removed.map((f) => `${rel}/${f}`))
    result.own.push(...reading.own.map((f) => `${rel}/${f}`))
    for (const [name, version] of Object.entries(await declaredDependencies(srcDir))) {
      if (!installed.has(name)) result.missingDependencies[name] = version
    }
    for (const name of await declaredModules(srcDir)) wanted.add(name)
  }

  // A refreshed module may import a library that did not exist when the project
  // copied it, and will not load without it. It is part of what was asked for,
  // so it is added, with whatever it imports in turn (a Set grows while walked).
  for (const name of wanted) {
    const destDir = path.join(modulesDest, name)
    if (!bundled.has(name) || (await exists(destDir))) continue
    const srcDir = path.join(tplInfra, 'modules', name)
    if (leave(destDir)) continue
    await copyTemplateDir(srcDir, destDir, { excludeTests: true, quiet: true, leave })
    result.added.push(`packages/infra/modules/${name}`)
    for (const [dep, version] of Object.entries(await declaredDependencies(srcDir))) {
      if (!installed.has(dep)) result.missingDependencies[dep] = version
    }
    for (const next of await declaredModules(srcDir)) wanted.add(next)
  }

  return result
}
