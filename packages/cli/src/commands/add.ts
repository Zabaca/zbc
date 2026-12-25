import * as path from 'node:path'
import * as fs from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { defineCommand } from 'citty'
import { findProjectRoot } from '../utils/find-project-root'
import { missingEngineNames } from '../utils/engine-carries'
import { refuseExtraArguments } from '../utils/extra-arguments'
import { loadConfig } from '../utils/load-config'
import { REMOVED_APPS } from '../utils/removed-apps'
import {
  bundledAppsCandidates,
  bundledModulesCandidates,
  copyTemplateDir,
  copyTemplateFile,
} from '../utils/copy-template'
import { isVendorMode, VENDOR_PREFIX } from '../utils/subtree'
import { templateCommit } from '../utils/template-source'
import { STAMP_FILE, writeTemplateStamp } from '../utils/vendor-stamp'
import { addVendoredApp, VENDORED_APPS, type VendoredApp } from '../utils/vendored-app'
import pkg from '../../package.json' with { type: 'json' }

interface RegistryFile {
  path: string
}

/**
 * What a `registry.json` directory *is*.
 *
 * `library` is the third kind because the first two did not cover what four
 * bundled directories already were: `cloudflare-api`, `host-exec`,
 * `incus-core` and `provision-core` define no module, and said so in prose, in
 * a field meant for the human reading post-install output ("Not a module: it
 * exports no defineModule…"). Two consumers reached the same shape
 * independently (varnick's `client-core`, another's `tailscale-core`), the
 * latter naming `provision-core` as the precedent it copied. Naming the kind
 * is what lets `zbc add` stop offering a library an instance file, and what
 * gives a later engine change something to branch on other than parsing the
 * module's source.
 */
export type RegistryKind = 'module' | 'library' | 'app'

const REGISTRY_KINDS: readonly RegistryKind[] = ['module', 'library', 'app']

/**
 * Refuse a manifest whose kind is not one of the three, or which carries a
 * field belonging to a kind it is not. Runs before anything is copied: a
 * typo'd kind that silently fell through to the `module` default would install
 * a library and then tell the caller to write an instance file importing it.
 */
export function validateRegistry(
  registry: { kind?: string; targetDir?: string; instanceFile?: string },
  dirName: string,
): void {
  const kind = registry.kind ?? 'module'
  if (!REGISTRY_KINDS.includes(kind as RegistryKind)) {
    throw new Error(
      `${dirName}/registry.json declares kind "${String(kind)}" — expected one of ${REGISTRY_KINDS.join(', ')}.`,
    )
  }
  if (kind !== 'app' && (registry.targetDir || registry.instanceFile)) {
    throw new Error(
      `${dirName}/registry.json is kind "${kind}" but declares targetDir/instanceFile, which only an app template has.`,
    )
  }
  if (kind === 'app' && !registry.targetDir) {
    throw new Error(`app template "${dirName}" is missing targetDir in registry.json`)
  }
}

interface RegistryManifest {
  name: string
  /** 'module' (default): a resource-owning module, vendored into
   *  packages/infra/modules/. 'library': code the modules beside it import and
   *  that defines no module — same directory shape, same install path, but
   *  nothing to write an instance file for. 'app': a full package scaffolded
   *  into targetDir (e.g. packages/secret-relay). */
  kind?: RegistryKind
  description?: string
  files?: RegistryFile[]
  /** app only: where the package lands, relative to the project root. */
  targetDir?: string
  /** The sibling directories under modules/ this one imports as `../<name>` —
   *  a module's or library's code dependencies, an app's infra dependencies.
   *  Installed first, transitively, so a copy-mode `zbc add` never leaves a
   *  relative import dangling. */
  modules?: string[]
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  secrets?: string[]
  signupUrl?: string
  tokenUrl?: string
  instructions?: string
  /** app only: generate this instance file under environments/<env>/ after
   *  scaffolding, substituting {{ACCOUNT_ID}} / {{PROJECT_NAME}}. Keeps the
   *  one-command flow declarative: files land in the repo, `zbc apply`
   *  converges (CONTEXT.md: scaffold freely, deploy only through the graph). */
  instanceFile?: string
  instanceTemplate?: string
}

interface ResolvedModule {
  dir: string
  /** true → the module lives in this project's vendor/zbc subtree (no copy). */
  vendored: boolean
}

/** Vendor-mode projects resolve modules from vendor/zbc first — the vendored
 *  copy is version-matched to the project. Apps stay CLI-bundled either way
 *  (the core split carries only the infra engine + modules). */
async function resolveModuleSource(projectRoot: string, name: string): Promise<ResolvedModule> {
  if (await isVendorMode(projectRoot)) {
    const dir = path.join(projectRoot, VENDOR_PREFIX, 'modules', name)
    if (await Bun.file(path.join(dir, 'registry.json')).exists()) {
      return { dir, vendored: true }
    }
  }
  for (const candidate of [...bundledModulesCandidates(), ...bundledAppsCandidates()]) {
    const dir = path.join(candidate, name)
    const registry = path.join(dir, 'registry.json')
    if (await Bun.file(registry).exists()) return { dir, vendored: false }
  }
  throw new Error(
    `"${name}" not found in built-in registry. Available: ${bundledRegistryNames().join(', ')}.`,
  )
}

/**
 * Every name `resolveModuleSource` can resolve out of the bundled templates.
 *
 * Computed, because the hand-written literal this replaced went stale the first
 * time the modules directory grew: the four host primitives contributed from
 * the contributing repository resolved fine and were advertised nowhere, so a caller
 * who did not already know they existed had no way to find them. Every other
 * "Available:" in this CLI joins a live array (`apply.ts`, `destroy.ts`,
 * `engine/resolve.ts`); this is now the same shape. `add-registry.test.ts`
 * compares the sentence against an independent walk of the same directories.
 *
 * The glob matches `resolveModuleSource`'s own test — a directory is offerable
 * exactly when it holds a `registry.json` — and mirrors the scan `secret.ts`
 * runs over the same directory for the same reason.
 */
export function bundledRegistryNames(): string[] {
  const names = new Set<string>()
  for (const candidate of [...bundledModulesCandidates(), ...bundledAppsCandidates()]) {
    for (const hit of new Bun.Glob('*/registry.json').scanSync({ cwd: candidate })) {
      names.add(path.dirname(hit))
    }
  }
  return [...names].toSorted()
}

export interface AddableEntry {
  name: string
  kind: RegistryKind
  description: string
}

const LINE_WIDTH = 90

/**
 * The first sentence of a manifest's description, cut to one line. The
 * manifests carry paragraphs for the post-install output; a list wants the
 * gist.
 */
export function oneLine(description: string | undefined): string {
  const flat = (description ?? '').replace(/\s+/g, ' ').trim()
  if (flat === '') return '(no description)'
  const sentence = flat.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? flat
  if (sentence.length <= LINE_WIDTH) return sentence
  const cut = sentence.slice(0, LINE_WIDTH - 1)
  return `${cut.slice(0, cut.lastIndexOf(' '))}…`
}

/**
 * Everything `zbc add <name>` would accept, read the way it reads it: a
 * `registry.json` found by `resolveModuleSource` (this project's vendored
 * engine first, then the bundled templates), plus the vendored apps. Run in a
 * project or outside one; outside, only the bundled templates are known.
 */
export async function addableEntries(projectRoot?: string): Promise<AddableEntry[]> {
  const names = new Set(bundledRegistryNames())
  if (projectRoot && (await isVendorMode(projectRoot))) {
    const dir = path.join(projectRoot, VENDOR_PREFIX, 'modules')
    for (const hit of new Bun.Glob('*/registry.json').scanSync({ cwd: dir })) {
      names.add(path.dirname(hit))
    }
  }
  const entries: AddableEntry[] = []
  for (const name of [...names].toSorted()) {
    const source = await resolveModuleSource(projectRoot ?? '', name)
    const registry = (await Bun.file(
      path.join(source.dir, 'registry.json'),
    ).json()) as RegistryManifest
    entries.push({
      name,
      kind: registry.kind ?? 'module',
      description: oneLine(registry.description),
    })
  }
  for (const app of Object.values(VENDORED_APPS)) {
    entries.push({ name: app.name, kind: 'app', description: oneLine(app.description) })
  }
  const order: Record<RegistryKind, number> = { module: 0, app: 1, library: 2 }
  return entries.toSorted((a, b) => order[a.kind] - order[b.kind] || a.name.localeCompare(b.name))
}

function formatAddable(entries: AddableEntry[]): string {
  const width = Math.max(...entries.map((e) => e.name.length))
  const kindWidth = Math.max(...entries.map((e) => e.kind.length))
  return entries
    .map((e) => `${e.name.padEnd(width)}  ${e.kind.padEnd(kindWidth)}  ${e.description}`)
    .join('\n')
}

function run(cwd: string, cmd: string, args: string[]): Promise<void> {
  console.log(`  ${cmd} ${args.join(' ')}  (in ${path.relative(process.cwd(), cwd) || '.'})`)
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { cwd, stdio: 'inherit' })
    proc.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`${cmd} ${args[0]} exited with code ${code}`))
    })
    proc.on('error', reject)
  })
}

function bunAdd(
  cwd: string,
  deps: Record<string, string>,
  flag?: '--dev' | '--optional',
): Promise<void> {
  const entries = Object.entries(deps)
  if (entries.length === 0) return Promise.resolve()
  const args = ['add']
  if (flag) args.push(flag)
  for (const [name, version] of entries) args.push(`${name}@${version}`)
  return run(cwd, 'bun', args)
}

function printPostInstall(registry: RegistryManifest): void {
  console.log('')
  console.log(`✓ ${registry.name} installed${registry.kind === 'library' ? ' (library)' : ''}`)
  console.log('')
  if (registry.secrets && registry.secrets.length > 0) {
    console.log('Required secrets:')
    for (const s of registry.secrets) console.log(`  - ${s}`)
  }
  if (registry.signupUrl) console.log(`Sign up:  ${registry.signupUrl}`)
  if (registry.tokenUrl) console.log(`Get token: ${registry.tokenUrl}`)
  if (registry.instructions) {
    console.log('')
    console.log(registry.instructions)
  }
}

/**
 * Refuse, before anything is written, an add whose files the project's copied
 * engine is too old to load. `names` and what they import, less what is there.
 */
async function assertEngineCarries(
  asked: string,
  names: string[],
  projectRoot: string,
  infraDir: string,
): Promise<void> {
  const modules: Record<string, string> = {}
  const queue = [...names]
  for (const name of queue) {
    const source = await resolveModuleSource(projectRoot, name)
    const destDir = path.join(infraDir, 'modules', name)
    if (modules[name] || source.vendored) continue
    if (await Bun.file(path.join(destDir, 'registry.json')).exists()) continue
    modules[name] = source.dir
    const registry = (await Bun.file(
      path.join(source.dir, 'registry.json'),
    ).json()) as RegistryManifest
    queue.push(...(registry.modules ?? []).filter((dep) => !queue.includes(dep)))
  }
  const [first] = Object.values(modules)
  if (!first) return
  const missing = missingEngineNames({
    projectSrc: path.join(infraDir, 'src'),
    templateSrc: path.resolve(first, '../../src'),
    modules,
  })
  if (missing.length === 0) return
  console.error(
    [
      `✗ ${asked} needs a newer engine than packages/infra/src holds. It lacks:`,
      ...missing.map((line) => `    ${line}`),
      'Nothing was added. Bring the engine up first, commit, then add it:',
      `    bunx @zabaca/zbc@${pkg.version} update && git add -A && git commit -m 'zbc update' && bunx @zabaca/zbc@${pkg.version} add ${asked}`,
    ].join('\n'),
  )
  process.exit(1)
}

/** Make a module usable: vendor-mode modules already live in vendor/zbc (only
 *  their dependencies install); copy mode vendors into packages/infra/modules/
 *  as before. Skips if already copied. */
async function installModule(
  moduleName: string,
  projectRoot: string,
  infraDir: string,
  opts: { quietSkip?: boolean; seen?: Set<string>; asDependency?: boolean } = {},
): Promise<RegistryManifest | null> {
  const source = await resolveModuleSource(projectRoot, moduleName)

  const registry = (await Bun.file(
    path.join(source.dir, 'registry.json'),
  ).json()) as RegistryManifest
  validateRegistry(registry, moduleName)

  if (registry.kind === 'app') {
    throw new Error(`"${moduleName}" is an app template, not an infra module`)
  }

  // The sibling directories this one imports as `../<name>`, first. The graph
  // is walked with a seen-set rather than a depth counter because a library may
  // depend on a library (incus-core → host-exec) and two modules routinely name
  // the same one.
  const seen = opts.seen ?? new Set<string>()
  seen.add(moduleName)
  for (const dep of registry.modules ?? []) {
    if (seen.has(dep)) continue
    const depRegistry = await installModule(dep, projectRoot, infraDir, {
      quietSkip: true,
      seen,
      asDependency: true,
    })
    if (depRegistry) {
      console.log(`  ↳ ${depRegistry.kind === 'library' ? 'library' : 'module'} it imports: ${dep}`)
      printPostInstall(depRegistry)
    }
  }

  if (source.vendored) {
    console.log(
      `zbc add: ${moduleName} (already vendored at ${VENDOR_PREFIX}/modules/${moduleName}/ — installing dependencies only)`,
    )
    if (registry.dependencies) await bunAdd(infraDir, registry.dependencies)
    if (registry.devDependencies) await bunAdd(infraDir, registry.devDependencies, '--dev')
    if (registry.optionalDependencies) {
      await bunAdd(infraDir, registry.optionalDependencies, '--optional')
    }
    // A vendored dependency was already on disk before this command ran, so it
    // has no post-install worth printing — copy mode signals the same thing by
    // returning null when the directory is already there. Only a name the
    // caller typed earns the full block.
    return opts.asDependency ? null : registry
  }

  const destDir = path.join(infraDir, 'modules', moduleName)

  if (await Bun.file(path.join(destDir, 'registry.json')).exists()) {
    if (!opts.quietSkip) {
      console.log(
        `✓ ${moduleName} already installed at packages/infra/modules/${moduleName}/ — skipping`,
      )
    }
    return null
  }

  console.log(`zbc add: ${moduleName}`)

  // Fill in any engine file this repo does not have yet. `zbc init` lays down
  // packages/infra/src/ once, at scaffold time, and every module imports
  // '../../src/define-module' from it — so a repo initialized on an older CLI
  // has whatever src/ shipped THEN, and a module added today can import a file
  // that does not exist in its tree. `context.ts` is the first such addition:
  // `fly`, `cloudflare-api` and `provision-core` import it. Skip-if-exists, so
  // a consumer's own edits to the files they already have are untouched.
  // `../../src` from the module directory is literally the path its own import
  // statements resolve, in either layout.
  await copyTemplateDir(path.resolve(source.dir, '../../src'), path.join(infraDir, 'src'), {
    excludeTests: true,
  })

  await fs.mkdir(destDir, { recursive: true })
  for (const f of registry.files ?? []) {
    await copyTemplateFile(path.join(source.dir, f.path), path.join(destDir, f.path))
  }
  // Always copy registry.json (used as install marker + future upgrade ref)
  await copyTemplateFile(
    path.join(source.dir, 'registry.json'),
    path.join(destDir, 'registry.json'),
  )

  if (registry.dependencies) await bunAdd(infraDir, registry.dependencies)
  if (registry.devDependencies) await bunAdd(infraDir, registry.devDependencies, '--dev')
  if (registry.optionalDependencies) {
    await bunAdd(infraDir, registry.optionalDependencies, '--optional')
  }

  return registry
}

/** Scaffold an app template (a full package) into its targetDir. */
async function installApp(
  registry: RegistryManifest,
  sourceDir: string,
  projectRoot: string,
  infraDir: string,
): Promise<void> {
  // `validateRegistry` already refused an app with no targetDir; this keeps the
  // failure a named error rather than a join that resolves to the project root.
  if (!registry.targetDir) {
    throw new Error(`app template "${registry.name}" is missing targetDir in registry.json`)
  }
  const destDir = path.join(projectRoot, registry.targetDir)

  if (await Bun.file(path.join(destDir, 'package.json')).exists()) {
    console.log(`✓ ${registry.name} already scaffolded at ${registry.targetDir}/ — skipping`)
    return
  }

  await assertEngineCarries(registry.name, registry.modules ?? [], projectRoot, infraDir)
  console.log(`zbc add: ${registry.name} (app)`)

  // 1. Auto-vendor the infra modules this app depends on. One seen-set across
  //    the whole list: two of an app's modules routinely name the same library
  //    (`cloudflare-api`), and a fresh walk per entry would install it twice.
  const seen = new Set<string>()
  for (const dep of registry.modules ?? []) {
    if (seen.has(dep)) continue
    const depRegistry = await installModule(dep, projectRoot, infraDir, {
      quietSkip: true,
      seen,
      asDependency: true,
    })
    if (depRegistry) {
      console.log(`  ↳ vendored dependency module: ${dep}`)
      printPostInstall(depRegistry)
    }
  }

  // 2. Copy the package verbatim — app templates are placeholder-free (all
  //    per-project identity lives in the instance file: workerName,
  //    r2Bindings, workerVars). registry.json stays in the CLI — it's not app
  //    code. `vars` kept for future templates; a no-op with no {{}} tokens.
  const { project } = await loadConfig(projectRoot)
  //    `.wrangler` is local miniflare state (SQLite DO/KV files) that appears the moment
  //    anyone runs `wrangler dev` in the template dir. It is gitignored so it never gets
  //    committed, but npm's default-ignore list doesn't cover it, so it ships in the
  //    published tarball — and copyTemplateFile reads through `.text()`, so those binary
  //    files would land in the consumer's package mangled by a UTF-8 round-trip.
  //    `.DS_Store` is the same class of debris.
  await copyTemplateDir(sourceDir, destDir, {
    vars: { PROJECT_NAME: project },
    exclude: ['registry.json', 'node_modules', '.wrangler', '.DS_Store'],
    // A pack leaves bunfig.toml out, so a template holds it without the extension.
    rename: { bunfig: 'bunfig.toml' },
  })

  // 2b. Say where the copy came from. From here it is the project's own, to
  //     change (ADR-0025); the stamp is what lets a reader tell its changes
  //     from an older copy of ours. Written before the install below, so a
  //     failed install does not leave a copy that says nothing. A stamp that
  //     cannot be read is a warning, not a failure: `add` has never needed it.
  try {
    // Keyed by the template's folder, which is what a survey finds its history by.
    await writeTemplateStamp(projectRoot, path.basename(sourceDir), {
      cliVersion: pkg.version,
      commit: templateCommit(),
      path: registry.targetDir,
    })
    console.log(`  recorded where ${registry.name} came from in ${STAMP_FILE}`)
  } catch (err) {
    console.log(`  not recorded in ${STAMP_FILE}: ${(err as Error).message}`)
  }

  // 3. Install workspace deps (the app ships its own package.json).
  await run(projectRoot, 'bun', ['install'])

  printPostInstall(registry)
}

/** Generate an app's declared instance file. Files only — convergence stays
 *  with `zbc apply` (never deploys from here). */
async function generateInstanceFile(
  registry: RegistryManifest,
  projectRoot: string,
  opts: { accountId?: string; env: string },
): Promise<void> {
  if (!registry.instanceFile || !registry.instanceTemplate) return

  const instancePath = path.join(
    projectRoot,
    'packages/infra/environments',
    opts.env,
    registry.instanceFile,
  )
  const instanceName = registry.instanceFile.replace(/\.ts$/, '')

  if (await Bun.file(instancePath).exists()) {
    console.log(`✓ instance file already exists at ${path.relative(projectRoot, instancePath)}`)
    return
  }
  if (registry.instanceTemplate.includes('{{ACCOUNT_ID}}') && !opts.accountId) {
    console.log('')
    console.log(
      `No --account-id given — create the instance file yourself, or re-run: zbc add ${registry.name} --account-id <cloudflare account id>`,
    )
    return
  }

  const { project } = await loadConfig(projectRoot)
  const content = registry.instanceTemplate
    .replaceAll('{{ACCOUNT_ID}}', opts.accountId ?? '')
    .replaceAll('{{PROJECT_NAME}}', project)
  await fs.mkdir(path.dirname(instancePath), { recursive: true })
  await Bun.write(instancePath, content)
  console.log(`✓ instance file generated: ${path.relative(projectRoot, instancePath)}`)
  console.log('')
  console.log(`Deploy it with: zbc apply ${opts.env} ${instanceName}`)
}

export const addCommand = defineCommand({
  meta: {
    name: 'add',
    description: 'Vendor a built-in infra module or app template into this project',
  },
  args: {
    module: {
      type: 'positional',
      description:
        'Module or app name (e.g. turso, cloudflare, cloudflare-email, r2, secret-relay, space, walgit); `zbc add --list` shows them all',
      required: false,
    },
    list: {
      type: 'boolean',
      description:
        'List what can be added, with one line each (a library is installed for you by the modules that import it)',
      default: false,
    },
    'account-id': {
      type: 'string',
      description: 'Cloudflare account id — lets app templates generate their instance file',
    },
    env: {
      type: 'string',
      description: 'Environment for the generated instance file (default: production)',
      default: 'production',
    },
    prompt: {
      type: 'boolean',
      description: 'Collect missing registry-declared secrets via a Secret Request (default: true)',
      default: true,
    },
    ref: {
      type: 'string',
      description:
        'Vendored apps (space, walgit): the ref to pull (default: the newest version tag)',
    },
    'app-url': {
      type: 'string',
      description: 'Vendored apps (space, walgit): pull from this repository instead (a fork)',
    },
  },
  async run({ args }) {
    refuseExtraArguments(args, 1, (ignored, extra) =>
      [
        `zbc add takes one name: ${ignored} would be ignored. Nothing was added.`,
        'Add one per command:',
        ...[args.module, ...extra].map((name) => `  zbc add ${name}`),
      ].join('\n'),
    )

    if (args.list) {
      const root = await findProjectRoot().catch(() => undefined)
      console.log(formatAddable(await addableEntries(root)))
      return
    }
    const name = args.module
    if (!name) {
      console.error('✗ Name a module or app to add, or run `zbc add --list` to see them.')
      process.exit(1)
    }
    const removed = REMOVED_APPS[name]
    if (removed) {
      console.error(removed.line)
      process.exit(1)
    }
    const projectRoot = await findProjectRoot()
    const infraDir = path.join(projectRoot, 'packages/infra')

    if (!(await Bun.file(path.join(infraDir, 'package.json')).exists())) {
      console.error('✗ packages/infra/ not found. Run `zbc init` first.')
      process.exit(1)
    }

    // A vendored app is not in this package: it is pulled from its own public
    // copy, so it is looked for by name before the bundled registry is.
    const vendoredApp = VENDORED_APPS[name]
    if (vendoredApp) {
      await addVendored(vendoredApp, projectRoot, infraDir, {
        ref: args.ref,
        url: args['app-url'],
        env: args.env,
      })
      return
    }

    const source = await resolveModuleSource(projectRoot, name)
    const registry = (await Bun.file(
      path.join(source.dir, 'registry.json'),
    ).json()) as RegistryManifest
    validateRegistry(registry, name)

    if (registry.kind === 'app') {
      await installApp(registry, source.dir, projectRoot, infraDir)
      await generateInstanceFile(registry, projectRoot, {
        accountId: args['account-id'],
        env: args.env,
      })
      await collectDeclaredSecrets(registry, projectRoot, args.env, args.prompt)
      return
    }

    await assertEngineCarries(name, [name], projectRoot, infraDir)
    const installed = await installModule(name, projectRoot, infraDir)
    if (installed) {
      printPostInstall(installed)
      // From packages/infra/environments/<env>/: four .. to the repo root.
      const importPath = source.vendored
        ? `../../../../${VENDOR_PREFIX}/modules/${name}`
        : `../../modules/${name}`
      console.log('')
      // A library defines no module, so there is no instance to declare — it is
      // imported by the modules beside it, as `../<name>`.
      console.log(
        registry.kind === 'library'
          ? `Next: import it from a module beside it as \`../${name}\`.`
          : `Next: create an instance file under packages/infra/environments/<env>/ that imports from ${importPath}.`,
      )
    }
    await collectDeclaredSecrets(registry, projectRoot, args.env, args.prompt)
  },
})

/**
 * `zbc add <vendored app>`: pull the app's public copy into the project as a
 * subtree, then install the zbc modules its deploy builds from. Files only, as
 * every `add` is: nothing is deployed, and what the pull left in the working
 * tree (the workspace entry, the starting files, the stamp) is the operator's
 * to read and commit.
 */
async function addVendored(
  app: VendoredApp,
  projectRoot: string,
  infraDir: string,
  opts: { ref?: string; url?: string; env: string },
): Promise<void> {
  console.log(`zbc add: ${app.name} (vendored app, pulled into ${app.prefix}/)`)
  let result: Awaited<ReturnType<typeof addVendoredApp>>
  try {
    result = await addVendoredApp(projectRoot, app, opts)
  } catch (err) {
    console.error(`✗ ${(err as Error).message}`)
    process.exit(1)
  }
  console.log(`  pulled ${result.ref} (${result.commit.slice(0, 12)}) as one squashed commit`)
  for (const pattern of result.workspacesAdded) console.log(`  workspace: ${pattern}`)

  // The modules the app's deploy builds its instances from. One seen-set, as an
  // app template's dependencies get.
  const seen = new Set<string>()
  for (const dep of result.manifest.modules ?? []) {
    if (seen.has(dep)) continue
    const depRegistry = await installModule(dep, projectRoot, infraDir, {
      quietSkip: true,
      seen,
      asDependency: true,
    })
    if (depRegistry) console.log(`  ↳ module its deploy uses: ${dep}`)
  }

  await run(projectRoot, 'bun', ['install'])

  console.log('')
  console.log(`✓ ${app.name} is at ${app.prefix}/, recorded in .zbc-vendor.json`)
  if (result.starter.written.length > 0) {
    console.log(
      `  Starting files for the "${opts.env}" environment were written; they are yours to edit.`,
    )
  }
  console.log(`  Read ${app.prefix}/docs/install.md for what to fill in before the first apply.`)
  console.log('  Review what the pull left in the working tree, and commit it.')
  console.log(
    `  Later: \`zbc update ${app.name}\` pulls a newer copy over it and keeps your edits.`,
  )
}

/** Post-install: collect the registry's declared secrets via a Secret Request.
 *  A missing relay downgrades to instructions — `add` itself still succeeds. */
async function collectDeclaredSecrets(
  registry: RegistryManifest,
  projectRoot: string,
  env: string,
  prompt: boolean,
): Promise<void> {
  const keys = registry.secrets ?? []
  if (keys.length === 0) return
  if (!prompt) {
    console.log('')
    console.log(`Secrets required in ${env}/secrets.yaml (skipped --no-prompt): ${keys.join(', ')}`)
    return
  }
  const { collectSecrets } = await import('./secret')
  try {
    await collectSecrets({
      projectRoot,
      env,
      keys,
      reason: `required by the ${registry.name} module`,
    })
  } catch (err) {
    if (err instanceof Error && err.message.includes('no Secret Relay found')) {
      console.log('')
      console.log(`Secrets still needed in ${env}/secrets.yaml: ${keys.join(', ')}`)
      console.log('(no Secret Relay deployed — `zbc add secret-relay` enables browser collection)')
      return
    }
    throw err
  }
}
