import * as path from 'node:path'
import * as fs from 'node:fs/promises'

interface CopyOptions {
  /** {{KEY}} → value substitution applied to the file body. */
  vars?: Record<string, string>
  /** Override skip-if-exists behavior. Default true. */
  skipIfExists?: boolean
  /** Directory/file basenames to skip (e.g. ['modules']). */
  exclude?: string[]
  /**
   * Skip `*.test.ts`. On for the infra engine and its modules, whose tests are
   * ours and not part of what a consumer is scaffolded — the published tarball
   * already drops them (`!templates/**\/*.test.ts` in the manifest's `files`),
   * so this is what makes running the CLI from a checkout produce the same
   * tree. OFF for app templates: that is code the consumer owns and maintains,
   * and its tests go with it.
   */
  excludeTests?: boolean
  /** Write without a line per file, for a caller that reports what changed itself. */
  quiet?: boolean
  /** A file or folder of the destination to leave alone, asked before it is touched. */
  leave?: (destPath: string) => boolean
}

function substitute(body: string, vars: Record<string, string>): string {
  return body.replace(/\{\{([A-Z0-9_]+)\}\}/g, (match, key: string) => {
    return vars[key] ?? match
  })
}

/**
 * Extensions a template may carry that are bytes rather than source. Kept as an
 * allow-list rather than sniffed: a template tree is ours, so what is in it is
 * known, and a guess that reads a source file as binary would silently stop
 * substituting its `{{VARS}}`.
 */
const BINARY_TEMPLATE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.ico',
  '.woff',
  '.woff2',
  '.pdf',
])

function isBinaryTemplate(sourcePath: string): boolean {
  return BINARY_TEMPLATE_EXTENSIONS.has(path.extname(sourcePath).toLowerCase())
}

/**
 * Copy a single template file. Returns true if written, false if skipped.
 * Always logs the action.
 */
export async function copyTemplateFile(
  sourcePath: string,
  destPath: string,
  opts: CopyOptions = {},
): Promise<boolean> {
  const skipIfExists = opts.skipIfExists !== false

  const destFile = Bun.file(destPath)
  if (skipIfExists && (await destFile.exists())) {
    console.log(`  skip ${path.relative(process.cwd(), destPath)} (exists)`)
    return false
  }

  // A binary template is copied as bytes, not as text. Every template was text
  // until walgit's `assets/agentgit-og.png` — the card its Worker serves — and
  // reading a file as UTF-8 and writing the string back does not round-trip:
  // the bytes that are not valid UTF-8 come out as U+FFFD, so the scaffolded
  // PNG is not a PNG. Substitution is skipped too, deliberately: `{{VARS}}` is
  // a source-text convention and a match inside compressed bytes would be
  // damage rather than configuration.
  if (isBinaryTemplate(sourcePath)) {
    await fs.mkdir(path.dirname(destPath), { recursive: true })
    await Bun.write(destPath, Bun.file(sourcePath))
    if (!opts.quiet) console.log(`  write ${path.relative(process.cwd(), destPath)}`)
    return true
  }

  let body = await Bun.file(sourcePath).text()
  if (opts.vars) body = substitute(body, opts.vars)

  await fs.mkdir(path.dirname(destPath), { recursive: true })
  await Bun.write(destPath, body)
  if (!opts.quiet) console.log(`  write ${path.relative(process.cwd(), destPath)}`)
  return true
}

/**
 * Recursively copy a directory of templates. Mirrors structure under destDir.
 * Optional rename map maps source basenames to dest names (e.g. `gitignore` →
 * `.gitignore`).
 */
export async function copyTemplateDir(
  sourceDir: string,
  destDir: string,
  opts: CopyOptions & { rename?: Record<string, string> } = {},
): Promise<void> {
  const rename = opts.rename ?? {}
  const exclude = new Set(opts.exclude ?? [])
  const entries = await fs.readdir(sourceDir, { withFileTypes: true })

  for (const entry of entries) {
    if (exclude.has(entry.name)) continue
    if (opts.excludeTests && entry.isFile() && entry.name.endsWith('.test.ts')) continue
    const srcPath = path.join(sourceDir, entry.name)
    const destName = rename[entry.name] ?? entry.name
    const destPath = path.join(destDir, destName)
    if (opts.leave?.(destPath)) continue

    if (entry.isDirectory()) {
      await copyTemplateDir(srcPath, destPath, opts)
    } else {
      await copyTemplateFile(srcPath, destPath, opts)
    }
  }
}

/** Resolve the bundled-templates directory relative to this CLI install. */
export function templatesRoot(): string {
  // import.meta.dir = .../packages/cli/src/utils → templates at ../../templates
  return path.resolve(import.meta.dir, '../../templates')
}

/** Path to bundled modules: packages/cli/templates/infra/modules/. */
export function bundledModulesCandidates(): string[] {
  return [path.resolve(import.meta.dir, '../../templates/infra/modules')]
}

/** Path to bundled app templates: packages/cli/templates/apps/. */
export function bundledAppsCandidates(): string[] {
  return [path.resolve(import.meta.dir, '../../templates/apps')]
}
