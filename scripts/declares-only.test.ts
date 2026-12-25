import { describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { parse } from '@babel/parser'

/**
 * Planning a change runs production's declarations with production's keys,
 * before anyone said yes to them (production.yml). So a declaration may only
 * declare. This reads each file and runs none of it. It guards against a
 * mistake and makes a way out plain to a reader; it is not a sandbox.
 */

const ROOT = fs.realpathSync(path.join(import.meta.dir, '..'))
const PRODUCTION = path.join(ROOT, 'packages/infra/environments/production')
const INFRA = path.join(ROOT, 'packages/infra')
/** zbc's own modules and engine types, where packages/infra links to. */
const ZBC = ['modules', 'src'].map((each) => fs.realpathSync(path.join(INFRA, each)))

/** A file that needs one of these, by name, with what it needs it for. */
const EXCEPTIONS: Record<string, { uses: string[]; why: string }> = {}

/** The ticket's list, and the other names that reach the same things. */
const NAMES = new Set([
  'process',
  'Bun',
  'fetch',
  'globalThis',
  'require',
  'eval',
  'Function',
  'global',
  'self',
  'window',
])
const CODE = /\.[cm]?[jt]sx?$/
/** Not code: the encrypted file, the placeholder and prose. */
const NOT_CODE = /(^|\/)(secrets\.yaml|\.gitkeep)$|\.(md|json)$/

const under = (file: string, dir: string): boolean => file.startsWith(`${dir}${path.sep}`)

type Node = { type: string; [key: string]: any }

/** What a source does that a declaration may not, and what it imports. */
function read(source: string): { uses: string[]; imports: string[] } {
  const uses: string[] = []
  const imports: string[] = []
  const tree = parse(source, {
    sourceType: 'module',
    plugins: ['typescript', 'jsx'],
    createImportExpressions: true,
  })

  const visit = (node: Node, parent?: Node, key?: string): void => {
    // A name that only labels: `{ fetch: 1 }`, `a.process`.
    const label =
      (key === 'key' && !parent?.computed && !parent?.shorthand) ||
      (key === 'property' && !parent?.computed)
    switch (node.type) {
      case 'Identifier':
      case 'JSXIdentifier':
        if (!label && NAMES.has(node.name)) uses.push(node.name)
        break
      case 'ImportDeclaration':
      case 'ExportNamedDeclaration':
      case 'ExportAllDeclaration':
        if (node.source) imports.push(node.source.value)
        // `with { type: 'macro' }` runs the import while the file loads.
        if (node.attributes?.length) uses.push('import attributes')
        break
      case 'ImportExpression':
        uses.push('import()')
        break
      case 'TSImportEqualsDeclaration':
        uses.push('require')
        break
      case 'MetaProperty':
        uses.push('import.meta')
        break
      // `x.constructor('…')` is `Function` by another road.
      case 'MemberExpression':
      case 'OptionalMemberExpression':
        if ((node.property.name ?? node.property.value) === 'constructor') uses.push('constructor')
        break
    }
    for (const [name, value] of Object.entries(node)) {
      if (name.endsWith('Comments') || name === 'extra') continue
      for (const child of Array.isArray(value) ? value : [value]) {
        if (child && typeof child.type === 'string') visit(child, node, name)
      }
    }
  }
  visit(tree.program as unknown as Node)
  return { uses, imports }
}

/** Everything wrong with `source`, were it the file `file`. */
function faults(file: string, source: string, seen = new Set<string>()): string[] {
  const name = path.relative(ROOT, file)
  const allowed = EXCEPTIONS[name]?.uses ?? []
  const { uses, imports } = read(source)
  const found = uses.filter((use) => !allowed.includes(use)).map((use) => `${name}: ${use}`)

  for (const specifier of imports) {
    let target: string | undefined
    try {
      target = Bun.resolveSync(specifier, path.dirname(file))
      if (path.isAbsolute(target)) target = fs.realpathSync(target)
    } catch {
      target = undefined
    }
    const ours =
      target !== undefined &&
      !target.includes(`${path.sep}node_modules${path.sep}`) &&
      [PRODUCTION, INFRA, ...ZBC].some((dir) => under(target, dir))
    if (!ours) {
      if (!allowed.includes(specifier)) found.push(`${name}: imports ${specifier}`)
      continue
    }
    // A helper beside zbc's own modules is held to the same.
    const helper = !ZBC.some((dir) => under(target!, dir)) && CODE.test(target!)
    if (helper && !seen.has(target!)) {
      seen.add(target!)
      found.push(...faults(target!, fs.readFileSync(target!, 'utf8'), seen))
    }
  }
  return found
}

const files = fs
  .readdirSync(PRODUCTION, { recursive: true, encoding: 'utf8' })
  .map((each) => path.join(PRODUCTION, each))
  .filter((each) => !fs.statSync(each).isDirectory())

describe('the production declarations', () => {
  test('there are some, and every file is code or known not to be', () => {
    expect(files.filter((file) => CODE.test(file)).length).toBeGreaterThan(0)
    expect(files.filter((file) => !CODE.test(file) && !NOT_CODE.test(file))).toEqual([])
  })

  test('each one only declares', () => {
    const found = files
      .filter((file) => CODE.test(file))
      .flatMap((file) => faults(file, fs.readFileSync(file, 'utf8')))
    expect(found).toEqual([])
  })
})

describe('what is forbidden is found', () => {
  const found = (source: string) =>
    faults(path.join(PRODUCTION, 'example.ts'), source).map((each) => each.split(': ')[1])

  const examples: Record<string, string> = {
    'const a = process.env.TOKEN': 'process',
    'const a = `${pro\\u0063ess.env.TOKEN}`': 'process',
    'Bun.spawnSync(["id"])': 'Bun',
    'await fetch("https://example.com")': 'fetch',
    'const a = { fetch }': 'fetch',
    'globalThis.x = 1': 'globalThis',
    'const a = require("./zabaca-zone")': 'require',
    'eval("1")': 'eval',
    'const a = new Function("return 1")': 'Function',
    'const a = (() => 1).constructor("return 1")': 'constructor',
    'const a = import.meta.require': 'import.meta',
    'const a = await import("./zabaca-zone")': 'import()',
    'import * as fs from "node:fs"': 'imports node:fs',
    'import { $ } from "bun"': 'imports bun',
    'import { z } from "zod"': 'imports zod',
    'export * from "../../../cli/src/engine/plan"': 'imports ../../../cli/src/engine/plan',
    'import a from "./zabaca-zone" with { type: "macro" }': 'import attributes',
  }

  for (const [source, what] of Object.entries(examples)) {
    test(source, () => {
      expect(found(source)).toContain(what)
    })
  }

  test("a comment, a string and a property's name are not uses", () => {
    const source = `
      import { r2Module } from '../../modules/r2'
      import zone from './zabaca-zone'
      // process.env, fetch()
      export default { process: 'Bun.spawn', fetch: zone.fetch, r2Module }
    `
    expect(found(source)).toEqual([])
  })
})
