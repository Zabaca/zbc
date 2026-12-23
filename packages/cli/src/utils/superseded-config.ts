import { parseSource, treeText } from './template-history'

/**
 * The engine's `config.ts` is one type and one identity function, and the one
 * engine file a project has had to edit: typing by hand a key the CLI already
 * read and the type it vendored did not have. Such a file matches no version of
 * ours, yet the version that ships the key holds everything the edit says.
 */

/** Every property of `interface ZbcConfig`, by dotted path, with its optionality and type. */
function members(list: any[], prefix: string, out: Map<string, string>): boolean {
  for (const member of list) {
    const type = member.typeAnnotation?.typeAnnotation
    if (member.type !== 'TSPropertySignature' || member.computed || !type) return false
    const name = `${prefix}${member.key.name ?? member.key.value}`
    const mark = `${member.readonly ? 'readonly ' : ''}${member.optional ? '?' : ''}`
    if (type.type === 'TSTypeLiteral') {
      out.set(name, `${mark}{}`)
      if (!members(type.members, `${name}.`, out)) return false
    } else out.set(name, `${mark}${treeText(type)}`)
  }
  return true
}

interface Split {
  members: Map<string, string>
  /** The file without the interface's members. */
  rest: string
  /** Comments outside the interface's braces, and inside them. */
  outside: string[]
  inside: string[]
}

function split(source: string): Split | null {
  let file: any
  try {
    file = parseSource(source, 'config.ts')
  } catch {
    return null
  }
  const body = file.program.body
    .map((node: any) => node.declaration ?? node)
    .find(
      (node: any) => node.type === 'TSInterfaceDeclaration' && node.id.name === 'ZbcConfig',
    )?.body
  if (!body) return null
  const out = new Map<string, string>()
  if (!members(body.body, '', out)) return null
  const outside: string[] = []
  const inside: string[] = []
  for (const comment of file.comments) {
    const text = comment.value
      .split('\n')
      .map((line: string) => line.replace(/^\s*\*?\s*/, '').trim())
      .filter(Boolean)
      .join(' ')
    if (comment.start > body.start && comment.end < body.end) inside.push(text)
    else outside.push(text)
  }
  body.body = []
  return { members: out, rest: treeText(file.program), outside, inside }
}

/**
 * Whether the project's `config.ts` says nothing the template's does not: the
 * same code and comments around the type, and every property of its type
 * declared the same way in ours. Comments inside the type go with the
 * properties they describe; the ones ours does not have are returned, to be
 * said. Null when ours does not supersede it.
 */
export function supersededConfig(project: string, template: string): { comments: string[] } | null {
  const theirs = split(project)
  const ours = split(template)
  if (!theirs || !ours || theirs.rest !== ours.rest) return null
  if ([...theirs.members].some(([name, type]) => ours.members.get(name) !== type)) return null
  if (theirs.outside.some((comment) => !ours.outside.includes(comment))) return null
  return { comments: theirs.inside.filter((comment) => !ours.inside.includes(comment)) }
}
