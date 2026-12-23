import { parseSource, treeText } from './template-history'
import { compareVersions } from './vendor-stamp'

/**
 * The engine's `config.ts` is one type and one identity function, and the one
 * engine file a project has had to edit: typing by hand a key the CLI already
 * read and the type it vendored did not have. Such a file matches no version of
 * ours, yet the version that ships the key holds everything the edit says.
 */

/**
 * The release that first shipped each key added to the type since the first
 * one. A new key in the template goes here too; a test holds the two together.
 */
export const ADDED_IN: Record<string, string> = {
  keyBroker: '0.31.0',
  'keyBroker.url': '0.31.0',
  'keyBroker.audience': '0.31.0',
  'keyBroker.rootToken': '0.33.0',
}

const said = (comment: { value: string }): string =>
  comment.value
    .split('\n')
    .map((line) => line.replace(/^\s*\*?\s*/, '').trim())
    .filter(Boolean)
    .join(' ')

interface Member {
  /** By dotted path. */
  name: string
  /** Its optionality and type. */
  type: string
  node: any
  literal: boolean
}

/** Every property of `interface ZbcConfig`, or false for a member that is not a plain property. */
function members(list: any[], prefix: string, out: Member[]): boolean {
  for (const node of list) {
    const type = node.typeAnnotation?.typeAnnotation
    if (node.type !== 'TSPropertySignature' || node.computed || !type) return false
    const name = `${prefix}${node.key.name ?? node.key.value}`
    const mark = `${node.readonly ? 'readonly ' : ''}${node.optional ? '?' : ''}`
    const literal = type.type === 'TSTypeLiteral'
    out.push({ name, type: `${mark}${literal ? '{}' : treeText(type)}`, node, literal })
    if (literal && !members(type.members, `${name}.`, out)) return false
  }
  return true
}

/**
 * The property a comment is about: the one it is inside, else the one whose
 * last line it ends, else the next one down.
 */
function ownerOf(comment: any, all: Member[]): string | undefined {
  const inside = all.find(
    (m) => !m.literal && m.node.start <= comment.start && comment.end <= m.node.end,
  )
  if (inside) return inside.name
  const trailed = all
    .filter((m) => m.node.loc.end.line === comment.loc.start.line && m.node.end <= comment.start)
    .toSorted((a, b) => b.node.end - a.node.end)[0]
  return (trailed ?? all.find((m) => m.node.start >= comment.end))?.name
}

interface Split {
  types: Map<string, string>
  /** The file without the interface's members. */
  rest: string
  /** Comments outside the interface's braces. */
  outside: string[]
  /** Comments inside them, each with the property it is about. */
  inside: { owner: string | undefined; text: string }[]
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
  const all: Member[] = []
  if (!members(body.body, '', all)) return null
  const outside: Split['outside'] = []
  const inside: Split['inside'] = []
  for (const comment of file.comments) {
    if (comment.start > body.start && comment.end < body.end) {
      inside.push({ owner: ownerOf(comment, all), text: said(comment) })
    } else outside.push(said(comment))
  }
  body.body = []
  return {
    types: new Map(all.map((m) => [m.name, m.type])),
    rest: treeText(file.program),
    outside,
    inside,
  }
}

/** The keys a `config.ts` types, by dotted path. */
export const configKeys = (source: string): string[] => [...(split(source)?.types.keys() ?? [])]

/**
 * Whether the project's `config.ts` differs from what it vendored only by keys
 * typed into it, which the template declares the same way. A key counts as
 * typed only if the release the project vendored lacked it, so with no record
 * of that release nothing does. Around the type the code and comments are the
 * template's; a new or changed comment is allowed only on a typed key, and is
 * returned, to be said. Null when the file is not that.
 */
export function supersededConfig(
  project: string,
  template: string,
  vendored: string | undefined,
): { comments: string[] } | null {
  const theirs = split(project)
  const ours = split(template)
  if (!theirs || !ours || theirs.rest !== ours.rest) return null
  if ([...theirs.types].some(([name, type]) => ours.types.get(name) !== type)) return null
  if (theirs.outside.some((comment) => !ours.outside.includes(comment))) return null

  const typed = new Set(
    [...theirs.types.keys()].filter((name) => {
      const added = ADDED_IN[name]
      return added && vendored && compareVersions(vendored, added) < 0
    }),
  )
  if (typed.size === 0) return null

  const comments: string[] = []
  for (const { owner, text } of theirs.inside) {
    if (ours.inside.some((mine) => mine.owner === owner && mine.text === text)) continue
    if (owner === undefined || !typed.has(owner)) return null
    comments.push(text)
  }
  return { comments }
}
