import * as path from 'node:path'
import * as fs from 'node:fs/promises'
import { defineCommand } from 'citty'
import { detectMode } from '../utils/detect-mode'
import { refuseExtraArguments } from '../utils/extra-arguments'
import { copyTemplateDir, copyTemplateFile, templatesRoot } from '../utils/copy-template'
import {
  coreRefForVersion,
  DEFAULT_CORE_URL,
  gitPrefix,
  gitTopLevel,
  projectSubdir,
  subtreeAdd,
  VENDOR_PREFIX,
} from '../utils/subtree'
import { hostWorkspaceGlobsCovering } from '../utils/host-workspaces'
import { STAMP_FILE, writeStamp } from '../utils/vendor-stamp'
import pkg from '../../package.json' with { type: 'json' }

async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true })
}

async function writeIfMissing(filePath: string, body: string): Promise<void> {
  const file = Bun.file(filePath)
  if (await file.exists()) {
    console.log(`  skip ${path.relative(process.cwd(), filePath)} (exists)`)
    return
  }
  await ensureDir(path.dirname(filePath))
  await Bun.write(filePath, body)
  console.log(`  write ${path.relative(process.cwd(), filePath)}`)
}

/**
 * Lay the CI workflows. A project at the repository's top level gets them
 * verbatim. One in a subfolder gets them at the TOP level's `.github/workflows/`
 * — GitHub reads no other — with every `run` step defaulted into the project
 * folder, so the same `bun install` / `bunx @zabaca/zbc apply` run in it.
 */
async function layWorkflows(tplRoot: string, repoTop: string, subdir: string): Promise<void> {
  const wfSrc = path.join(tplRoot, 'workflows')
  const wfDest = path.join(repoTop, '.github/workflows')
  if (subdir === '') {
    await copyTemplateDir(wfSrc, wfDest, { vars: PIN })
    return
  }
  for (const name of await fs.readdir(wfSrc)) {
    const body = (await Bun.file(path.join(wfSrc, name)).text()).replaceAll(
      '{{ZBC_VERSION}}',
      pkg.version,
    )
    // JSON-quoted: a double-quoted YAML scalar, whatever the folder is called.
    const defaults = `defaults:\n  run:\n    working-directory: ${JSON.stringify(subdir)}\n\njobs:`
    const dest = path.join(wfDest, name)
    if (await Bun.file(dest).exists()) {
      console.warn(
        `  warn: ${path.relative(process.cwd(), dest)} already exists (the host's own?) — zbc's ${name} was not written; merge it in by hand with working-directory: ${subdir}`,
      )
      continue
    }
    await writeIfMissing(dest, body.replace(/^jobs:/m, defaults))
  }
}

async function hoists(bunfig: string): Promise<boolean> {
  const file = Bun.file(bunfig)
  return (await file.exists()) && /^\s*linker\s*=\s*["']hoisted["']/m.test(await file.text())
}

/** Wrangler's local secrets stay out of git; the example beside them goes in. */
const DEV_VARS = '.dev.vars*'
const DEV_VARS_EXAMPLE = '!.dev.vars.example'

/** Add what `.gitignore` lacks of the two lines, at its end: the exception has to come last. */
async function ignoreDevVars(gitignore: string): Promise<void> {
  const file = Bun.file(gitignore)
  const text = (await file.exists()) ? await file.text() : ''
  const lines = text.split('\n').map((line) => line.trim())
  const ignored = Math.max(lines.lastIndexOf(DEV_VARS), lines.lastIndexOf(`**/${DEV_VARS}`))
  const missing =
    ignored === -1
      ? [DEV_VARS, DEV_VARS_EXAMPLE]
      : lines.lastIndexOf(DEV_VARS_EXAMPLE) > ignored
        ? []
        : [DEV_VARS_EXAMPLE]
  if (missing.length === 0) return
  const gap = text === '' || text.endsWith('\n') ? '' : '\n'
  await Bun.write(gitignore, `${text}${gap}${missing.join('\n')}\n`)
  console.log(`  add ${missing.join(' and ')} to ${path.relative(process.cwd(), gitignore)}`)
}

/** The CLI version a scaffold names, so a release reaches no unattended run by itself. */
const PIN = { ZBC_VERSION: pkg.version }

/** An existing manifest takes the pin beside what it declares; one that names the CLI keeps its own. */
async function pinExisting(manifestPath: string): Promise<void> {
  const text = await Bun.file(manifestPath).text()
  const manifest = JSON.parse(text) as Record<string, any>
  if (manifest.dependencies?.['@zabaca/zbc'] || manifest.devDependencies?.['@zabaca/zbc']) return
  manifest.devDependencies = { ...manifest.devDependencies, '@zabaca/zbc': pkg.version }
  // Indented as it was.
  const indent = /^([ \t]+)"/m.exec(text)?.[1] ?? '  '
  await Bun.write(manifestPath, `${JSON.stringify(manifest, null, indent)}\n`)
  console.log(`  pin @zabaca/zbc ${pkg.version} in package.json`)
}

export const initCommand = defineCommand({
  meta: {
    name: 'init',
    description: 'Scaffold zbc infrastructure into the current repo',
  },
  args: {
    project: {
      type: 'positional',
      description: 'Project name (defaults to the project directory name)',
      required: false,
    },
    dir: {
      type: 'string',
      description:
        'Scaffold the project into this folder (created if missing), as if run from inside it — e.g. deploy/zbc in a non-Bun repo',
      required: false,
    },
    claude: {
      type: 'boolean',
      description:
        'Write .claude/settings.json (default: only for a greenfield init at the repo top level; --no-claude never writes it)',
    },
    ci: {
      type: 'string',
      description: 'CI provider to scaffold (e.g. "github")',
      required: false,
    },
    // Declared as `sops` so that `--no-sops` reaches it: the parser reads
    // `--no-x` as x = false, never as a flag named `no-x`.
    sops: {
      type: 'boolean',
      description: 'Write .sops.yaml (--no-sops skips it)',
      default: true,
    },
    'non-interactive': {
      type: 'boolean',
      description: 'Fail instead of prompting',
      default: false,
    },
    subtree: {
      type: 'boolean',
      description:
        'Vendor the zbc engine + modules as a git subtree at vendor/zbc instead of copying them',
      default: false,
    },
    'core-url': {
      type: 'string',
      description: `zbc-core repository for --subtree (default: ${DEFAULT_CORE_URL})`,
    },
    'core-ref': {
      type: 'string',
      description: 'zbc-core ref for --subtree (default: the tag matching this CLI version)',
    },
  },
  async run({ args }) {
    refuseExtraArguments(
      args,
      1,
      (ignored) =>
        `zbc init takes one project name: ${ignored} would be ignored. Nothing was scaffolded.\n` +
        'Name it in one word, and give a folder to scaffold into with --dir <folder>.',
    )

    // The project root. Everything below is written relative to it, exactly as
    // if `init` had been run from inside it; only the CI workflows go to the
    // repository's top level, the one place GitHub reads them from.
    const cwd = args.dir ? path.resolve(process.cwd(), args.dir) : process.cwd()
    await ensureDir(cwd)
    const projectName = args.project ?? path.basename(cwd)
    const tplRoot = templatesRoot()
    // The host: the git top level, or — for `--dir` outside any git work tree
    // (copy mode needs no git) — the folder init was run from, so the folder
    // is still treated as a subfolder of the repo that holds it.
    let repoTop = gitTopLevel(cwd)
    let subdir = projectSubdir(cwd)
    if (repoTop === null && args.dir) {
      const rel = path.relative(process.cwd(), cwd)
      if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        repoTop = process.cwd()
        subdir = rel.split(path.sep).join('/')
      }
    }

    console.log(`zbc init: ${projectName}`)
    console.log(`  cwd:       ${cwd}`)
    if (subdir !== '') console.log(`  repo:      ${repoTop} (project in ${subdir}/)`)

    const mode = await detectMode(cwd)
    if (mode.kind === 'incompatible') {
      console.error(`✗ ${mode.reason}`)
      process.exit(1)
    }
    console.log(`  mode:      ${mode.kind}${args.subtree ? ' (subtree)' : ''}`)

    // A project folder the host's own workspace globs cover is one the host's
    // package manager will try to install and link too.
    if (repoTop !== null && subdir !== '') {
      const covering = await hostWorkspaceGlobsCovering(repoTop, subdir)
      if (covering.length > 0) {
        console.warn(
          `  warn: ${subdir}/ falls under the host repo's workspace globs (${covering.join(', ')}) — its package manager will try to manage this project too. Prefer a folder outside them (e.g. deploy/zbc).`,
        )
      }
    }
    const prefix = gitPrefix(cwd)
    const hadClaudeDir = await fs
      .stat(path.join(cwd, '.claude'))
      .then((st) => st.isDirectory())
      .catch(() => false)

    // 0. Subtree mode: vendor zbc-core FIRST — `git subtree add` demands a
    //    clean tree, so it must run before any scaffold file is written.
    let vendoredRef: string | undefined
    if (args.subtree) {
      const url = args['core-url'] ?? DEFAULT_CORE_URL
      const ref = args['core-ref'] ?? coreRefForVersion(pkg.version)
      vendoredRef = ref
      console.log(`  vendoring: ${url} @ ${ref} → ${prefix}`)
      try {
        subtreeAdd(cwd, { url, ref })
      } catch (err) {
        console.error(`✗ ${(err as Error).message}`)
        process.exit(1)
      }
    }

    const vars = { PROJECT_NAME: projectName, ...PIN }

    // 1. Greenfield-only root files
    if (mode.kind === 'greenfield') {
      await copyTemplateFile(
        path.join(tplRoot, 'root/package.json'),
        path.join(cwd, 'package.json'),
        { vars },
      )
      await copyTemplateFile(path.join(tplRoot, 'gitignore'), path.join(cwd, '.gitignore'))
    } else {
      await pinExisting(path.join(cwd, 'package.json'))
    }
    // A greenfield template has the lines already; a .gitignore that was there
    // first, or a workspace with none, gets them here.
    await ignoreDevVars(path.join(cwd, '.gitignore'))
    // packages/infra/tsconfig.json extends the root's, so a workspace without
    // one gets it too.
    await copyTemplateFile(
      path.join(tplRoot, 'root/tsconfig.json'),
      path.join(cwd, 'tsconfig.json'),
      {
        vars,
      },
    )

    // 2. zbc.config.ts (both modes). It imports the engine by path: a package
    //    name would need the package linked at the root, which an install need
    //    not do. Subtree mode doesn't copy packages/infra/src (the engine lives
    //    at vendor/zbc/src), so it rewrites the import.
    const configPath = path.join(cwd, 'zbc.config.ts')
    await copyTemplateFile(path.join(tplRoot, 'zbc.config.ts'), configPath, { vars })
    if (args.subtree) {
      // Rewrite whether we just wrote the file or it pre-existed (brownfield
      // migration): an engine import, by path or by '@<name>/infra', must become
      // the vendor path, since subtree mode doesn't provide packages/infra/src.
      const body = await Bun.file(configPath).text()
      const rewritten = body.replace(
        /'(?:@[^']+\/infra|\.\/packages\/infra\/src\/index)'/g,
        `'./${VENDOR_PREFIX}/src/index'`,
      )
      if (rewritten !== body) await Bun.write(configPath, rewritten)
    }

    // 2b. Subtree mode: how this project's installs are laid out. An existing
    //     Bun workspace's layout is not init's to change, so it is told.
    if (args.subtree) {
      const bunfig = path.join(cwd, 'bunfig.toml')
      if (mode.kind === 'greenfield' && !(await Bun.file(bunfig).exists())) {
        // Named without its extension in the templates: a pack leaves bunfig.toml out.
        await copyTemplateFile(path.join(tplRoot, 'bunfig'), bunfig)
      } else if (!(await hoists(bunfig))) {
        console.warn(
          `  warn: ${VENDOR_PREFIX}/ finds what it imports only in a hoisted install. If a module cannot find a package, add \`linker = "hoisted"\` under \`[install]\` in bunfig.toml and run \`bun install\`.`,
        )
      }
    }

    // 3. .sops.yaml (unless --no-sops)
    if (args.sops) {
      await copyTemplateFile(path.join(tplRoot, 'sops.yaml'), path.join(cwd, '.sops.yaml'))
    }

    // 4. packages/infra/ skeleton (always). Exclude modules — those are added
    //    on demand via `zbc add` — and README.md, which documents the zbc-core
    //    split repo, not the consumer's infra dir. Subtree mode also excludes
    //    src/: the engine is imported from vendor/zbc, never copied.
    const infraDest = path.join(cwd, 'packages/infra')
    await copyTemplateDir(path.join(tplRoot, 'infra'), infraDest, {
      vars,
      excludeTests: true,
      exclude: ['modules', 'README.md', ...(args.subtree ? ['src'] : [])],
    })

    // 4b. Subtree mode: the infra package.json ships exports "." → ./src/index.ts,
    //     which is unresolvable when src/ lives in vendor/zbc instead. Strip the
    //     exports whenever the engine src is absent (fresh subtree init, or a
    //     brownfield repo migrating after deleting its copied src).
    if (args.subtree && !(await Bun.file(path.join(infraDest, 'src/index.ts')).exists())) {
      const pkgPath = path.join(infraDest, 'package.json')
      const pkgBody = JSON.parse(await Bun.file(pkgPath).text()) as Record<string, unknown>
      if (pkgBody.exports !== undefined) {
        delete pkgBody.exports
        await Bun.write(pkgPath, `${JSON.stringify(pkgBody, null, 2)}\n`)
        console.log('  strip packages/infra/package.json exports (engine lives in vendor/zbc)')
      }
    }

    // 5. environments/ dirs with .gitkeep
    for (const env of ['production', 'preview']) {
      const envDir = path.join(infraDest, 'environments', env)
      await ensureDir(envDir)
      await writeIfMissing(path.join(envDir, '.gitkeep'), '')
    }

    // 6. CI workflows
    if (args.ci === 'github') {
      await layWorkflows(tplRoot, repoTop ?? cwd, subdir)
    } else if (args.ci) {
      console.warn(`  warn: unknown --ci=${args.ci} (only "github" supported)`)
    }

    // 7. Claude Code scaffolding. CLAUDE.md is skip-if-exists in any mode. The
    //    settings grant tool permissions and enable a plugin, which is not
    //    init's to decide for a repository that already exists: only a
    //    greenfield project at the top level gets them unasked.
    await copyTemplateFile(path.join(tplRoot, 'CLAUDE.md'), path.join(cwd, 'CLAUDE.md'), {
      vars,
    })
    await copyTemplateFile(
      path.join(tplRoot, 'docs/agents/domain.md'),
      path.join(cwd, 'docs/agents/domain.md'),
    )
    const existingRepo = mode.kind === 'monorepo' || subdir !== '' || hadClaudeDir
    const writeClaude = args.claude ?? !existingRepo
    if (writeClaude) {
      await copyTemplateDir(path.join(tplRoot, 'claude'), path.join(cwd, '.claude'))
    } else {
      console.log(
        args.claude === false
          ? '  skip .claude/settings.json (--no-claude)'
          : '  skip .claude/settings.json (existing repo — pass --claude to write it)',
      )
    }

    // 8. Vintage stamp — which engine this project is running, recorded at the
    //    project root so `git subtree push` can never carry it upstream.
    await writeStamp(cwd, {
      mode: args.subtree ? 'subtree' : 'copy',
      cliVersion: pkg.version,
      ...(vendoredRef ? { coreRef: vendoredRef, prefix } : {}),
    })
    console.log(`  write ${STAMP_FILE}`)

    console.log('')
    console.log('✓ init done')
    if (args.subtree) {
      console.log(
        `  engine + modules vendored at ${prefix}/: commit the scaffold, then never mix ${prefix}/ and other paths in one commit (a change to the copy is one commit with one reason)`,
      )
    }
    console.log('')
    if (args.dir)
      console.log(`Run the next steps from ${path.relative(process.cwd(), cwd) || '.'}/.`)
    const steps = [
      mode.kind === 'greenfield'
        ? 'bun install'
        : 'bun install                       # pick up packages/infra',
      ...(args.sops ? ['Add your age public keys to .sops.yaml'] : []),
      'bunx @zabaca/zbc add turso       # or cloudflare',
    ]
    console.log('Next steps:')
    steps.forEach((step, i) => console.log(`  ${i + 1}. ${step}`))
  },
})
