import { parseSource, treeText } from './template-history'

/**
 * The engine's `config.ts` is one type and one identity function, and the one
 * engine file a project has had to edit: typing by hand a key the CLI already
 * read and the type it vendored did not have. Such a file matches no version of
 * ours, yet the version that ships the key holds everything the edit says.
 */

const said = (comment: { value: string }): string =>
  comment.value
    .split('\n')
    .map((line) => line.replace(/^\s*\*?\s*/, '').trim())
    .filter(Boolean)
    .join(' ')

interface Member {
  /** Its optionality and type. */
  type: string
  /** The comments written above it. */
  docs: string[]
}

/** Every property of `interface ZbcConfig`, by dotted path. */
function members(list: any[], prefix: string, out: Map<string, Member>): boolean {
  for (const member of list) {
    const type = member.typeAnnotation?.typeAnnotation
    if (member.type !== 'TSPropertySignature' || member.computed || !type) return false
    const name = `${prefix}${member.key.name ?? member.key.value}`
    const mark = `${member.readonly ? 'readonly ' : ''}${member.optional ? '?' : ''}`
    const literal = type.type === 'TSTypeLiteral'
    out.set(name, {
      type: `${mark}${literal ? '{}' : treeText(type)}`,
      docs: (member.leadingComments ?? []).map(said),
    })
    if (literal && !members(type.members, `${name}.`, out)) return false
  }
  return true
}

interface Split {
  members: Map<string, Member>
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
  const out = new Map<string, Member>()
  if (!members(body.body, '', out)) return null
  const outside: string[] = []
  const inside: string[] = []
  for (const comment of file.comments) {
    if (comment.start > body.start && comment.end < body.end) inside.push(said(comment))
    else outside.push(said(comment))
  }
  body.body = []
  return { members: out, rest: treeText(file.program), outside, inside }
}

/**
 * Whether the project's `config.ts` is one a key was typed into, and says
 * nothing the template's does not: the same code and comments around the type,
 * and every property of its type declared the same way in ours. A key counts as
 * typed by hand when the file lacks the comment we publish it with; without one
 * there is no such edit, and a comment the project wrote is its own to keep.
 * Comments inside the type go with the properties they describe; the ones ours
 * does not have are returned, to be said. Null when ours does not supersede it.
 */
export function supersededConfig(project: string, template: string): { comments: string[] } | null {
  const theirs = split(project)
  const ours = split(template)
  if (!theirs || !ours || theirs.rest !== ours.rest) return null
  if ([...theirs.members].some(([name, { type }]) => ours.members.get(name)?.type !== type)) {
    return null
  }
  const typed = [...theirs.members.keys()].some((name) =>
    ours.members.get(name)!.docs.some((doc) => !theirs.inside.includes(doc)),
  )
  if (!typed) return null
  if (theirs.outside.some((comment) => !ours.outside.includes(comment))) return null
  return { comments: theirs.inside.filter((comment) => !ours.inside.includes(comment)) }
}
