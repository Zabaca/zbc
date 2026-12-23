import { fingerprint } from './template-history'

/**
 * The engine's `config.ts` is one type and one identity function, and the one
 * engine file a project has had to edit: typing by hand a key the CLI already
 * read and the type it vendored did not have. Such a file matches no version of
 * ours, yet the version that ships the key holds everything the edit says.
 */

/** Every property of `interface ZbcConfig`, by dotted path, with its optionality and type. */
function members(body: string, prefix: string, out: Map<string, string>): boolean {
  let at = 0
  while (at < body.length) {
    const gap = /^[\s;,]+/.exec(body.slice(at))
    if (gap) {
      at += gap[0].length
      continue
    }
    const head = /^(\w+)(\??)\s*:\s*/.exec(body.slice(at))
    if (!head) return false
    at += head[0].length
    const name = `${prefix}${head[1]}`
    if (body[at] === '{') {
      const end = closing(body, at)
      if (end === -1) return false
      out.set(name, `${head[2]}{}`)
      if (!members(body.slice(at + 1, end), `${name}.`, out)) return false
      at = end + 1
      continue
    }
    const type = /^[^;,\n{}]+/.exec(body.slice(at))
    if (!type) return false
    out.set(name, `${head[2]}${type[0].replace(/\s/g, '')}`)
    at += type[0].length
  }
  return true
}

function closing(text: string, open: number): number {
  let depth = 0
  for (let at = open; at < text.length; at++) {
    if (text[at] === '{') depth++
    else if (text[at] === '}' && --depth === 0) return at
  }
  return -1
}

function split(source: string): { members: Map<string, string>; rest: string } | null {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  const head = /interface ZbcConfig\s*\{/.exec(code)
  if (!head) return null
  const open = head.index + head[0].length - 1
  const end = closing(code, open)
  if (end === -1) return null
  const out = new Map<string, string>()
  if (!members(code.slice(open + 1, end), '', out)) return null
  return { members: out, rest: code.slice(0, open) + code.slice(end + 1) }
}

/**
 * Whether the project's `config.ts` says nothing the template's does not: the
 * same code around the type, and every property of its type declared the same
 * way in ours.
 */
export function supersededConfig(project: string, template: string): boolean {
  const theirs = split(project)
  const ours = split(template)
  if (!theirs || !ours) return false
  if (fingerprint(theirs.rest) !== fingerprint(ours.rest)) return false
  return [...theirs.members].every(([name, type]) => ours.members.get(name) === type)
}
