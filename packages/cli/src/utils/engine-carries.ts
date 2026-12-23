import * as fs from 'node:fs'
import * as path from 'node:path'

/**
 * `zbc add` in a copy-mode project writes a module from this CLI beside an
 * engine copied from whatever CLI laid it, and keeps every engine file already
 * there. So what is about to be written may import a name that engine does not
 * export, and fail at the next apply. This reads which, before anything is
 * written. Engine files the project lacks are filled in by `add`, so their own
 * imports are asked too.
 */

/** Named imports of an engine file: `from '../../src/x'` in a module, `from './x'` within src. */
function engineImports(source: string, from: RegExp): { file: string; names: string[] }[] {
  return [
    ...source.matchAll(/(?:import|export)\s+(?:type\s+)?\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g),
  ].flatMap(([, list, specifier]) => {
    const file = from.exec(specifier!)?.[1]
    if (!file) return []
    const names = list!
      .split(',')
      .map((name) =>
        name
          .trim()
          .replace(/^type\s+/, '')
          .replace(/\s+as\s+\w+$/, ''),
      )
      .filter(Boolean)
    return [{ file: `${file}.ts`, names }]
  })
}

function exportsName(source: string, name: string): boolean {
  return (
    new RegExp(
      `export\\s+(?:declare\\s+)?(?:async\\s+)?(?:function|const|let|class|type|interface|enum)\\s+${name}\\b`,
    ).test(source) ||
    new RegExp(`export\\s+(?:type\\s+)?\\{[^}]*\\b${name}\\b[^}]*\\}`).test(source) ||
    // A star re-export may carry it; refusing on a guess would block a sound add.
    /export\s+\*\s+from/.test(source)
  )
}

const sources = (dir: string) =>
  fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    : []

/** `name from src/file (needed by who)`, one per name the project's engine lacks. */
export function missingEngineNames(input: {
  projectSrc: string
  templateSrc: string
  /** The template folders of the modules that would be copied, by name. */
  modules: Record<string, string>
}): string[] {
  const { projectSrc, templateSrc } = input
  // No copied engine here (a subtree, or a symlink to the templates): nothing to be behind.
  if (!fs.existsSync(path.join(projectSrc, 'define-module.ts'))) return []
  const held = new Set(sources(projectSrc))
  const writing: { who: string; file: string; from: RegExp }[] = [
    ...sources(templateSrc)
      .filter((f) => !held.has(f))
      .map((f) => ({ who: `src/${f}`, file: path.join(templateSrc, f), from: /^\.\/([\w-]+)$/ })),
    ...Object.entries(input.modules).flatMap(([name, dir]) =>
      sources(dir).map((f) => ({
        who: name,
        file: path.join(dir, f),
        from: /^\.\.\/\.\.\/src\/([\w-]+)$/,
      })),
    ),
  ]
  const missing = new Set<string>()
  for (const { who, file, from } of writing) {
    for (const wanted of engineImports(fs.readFileSync(file, 'utf8'), from)) {
      if (!held.has(wanted.file)) continue
      const source = fs.readFileSync(path.join(projectSrc, wanted.file), 'utf8')
      for (const name of wanted.names) {
        if (!exportsName(source, name)) {
          missing.add(`${name} from src/${wanted.file} (needed by ${who})`)
        }
      }
    }
  }
  return [...missing].toSorted()
}
