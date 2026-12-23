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

/** Why a `config.ts` cannot be replaced, in words that name the line where one is at fault. */
interface Stop {
  stops: string
}

const at = (node: { loc: { start: { line: number } } }, what: string): Stop => ({
  stops: `line ${node.loc.start.line}${what}`,
})

/** Every property of `interface ZbcConfig`; hands back a member that is not a plain one. */
function members(list: any[], prefix: string, out: Member[]): any {
  for (const node of list) {
    const type = node.typeAnnotation?.typeAnnotation
    if (node.type !== 'TSPropertySignature' || node.computed || !type) return node
    const name = `${prefix}${node.key.name ?? node.key.value}`
    const mark = `${node.readonly ? 'readonly ' : ''}${node.optional ? '?' : ''}`
    const literal = type.type === 'TSTypeLiteral'
    out.push({ name, type: `${mark}${literal ? '{}' : treeText(type)}`, node, literal })
    const odd = literal && members(type.members, `${name}.`, out)
    if (odd) return odd
  }
  return null
}

/** The line of `theirs` where the two trees first differ, as deep as they can be walked together. */
function lineOfDifference(theirs: any, ours: any, near = 1): number {
  const line: number = theirs?.loc?.start.line ?? near
  if (!theirs || !ours || typeof theirs !== 'object') return line
  for (const key of Object.keys(theirs)) {
    // Wrapped in its key, so that `treeText` still drops how a thing is spelt.
    if (treeText({ [key]: theirs[key] }) !== treeText({ [key]: ours[key] })) {
      return lineOfDifference(theirs[key], ours[key], line)
    }
  }
  return line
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

interface Comment {
  text: string
  loc: { start: { line: number } }
}

interface Split {
  members: Map<string, Member>
  /** The file without the interface's members. */
  program: unknown
  /** Comments outside the interface's braces. */
  outside: Comment[]
  /** Comments inside them, each with the property it is about. */
  inside: (Comment & { owner: string | undefined })[]
}

function split(source: string): Split | Stop {
  let file: any
  try {
    file = parseSource(source, 'config.ts')
  } catch (err) {
    const line = (err as { loc?: { line: number } }).loc?.line
    return { stops: line ? `line ${line} does not parse` : 'it does not parse' }
  }
  const body = file.program.body
    .map((node: any) => node.declaration ?? node)
    .find(
      (node: any) => node.type === 'TSInterfaceDeclaration' && node.id.name === 'ZbcConfig',
    )?.body
  if (!body) return { stops: 'it declares no `interface ZbcConfig`' }
  const all: Member[] = []
  const odd = members(body.body, '', all)
  if (odd) return at(odd, ' is a member of `ZbcConfig` that is not a plain property')
  const outside: Split['outside'] = []
  const inside: Split['inside'] = []
  for (const comment of file.comments) {
    const read = { text: said(comment), loc: comment.loc }
    if (comment.start > body.start && comment.end < body.end) {
      inside.push({ ...read, owner: ownerOf(comment, all) })
    } else outside.push(read)
  }
  body.body = []
  return {
    members: new Map(all.map((m) => [m.name, m])),
    program: file.program,
    outside,
    inside,
  }
}

/** The keys a `config.ts` types, by dotted path. */
export const configKeys = (source: string): string[] => {
  const read = split(source)
  return 'stops' in read ? [] : [...read.members.keys()]
}

/**
 * Whether the project's `config.ts` differs from what it vendored only by keys
 * typed into it, which the template declares the same way. A key counts as
 * typed only if the release the project vendored lacked it, so with no record
 * of that release nothing does. A key that release had must still be there: one
 * the project deleted would come back. Around the type the code and comments
 * are the template's; a new or changed comment is allowed only on a typed key,
 * and is returned, to be said. Anything else stops, and says why.
 */
export function supersededConfig(
  project: string,
  template: string,
  vendored: string | undefined,
): { comments: string[] } | Stop {
  const theirs = split(project)
  if ('stops' in theirs) return theirs
  const ours = split(template)
  if ('stops' in ours) return ours
  if (treeText(theirs.program) !== treeText(ours.program)) {
    const line = lineOfDifference(theirs.program, ours.program)
    return { stops: `line ${line} is not as zbc writes it` }
  }
  for (const [name, member] of theirs.members) {
    const mine = ours.members.get(name)
    if (!mine) return at(member.node, `: \`${name}\` is not a key of zbc's type`)
    if (mine.type !== member.type) {
      return at(member.node, `: \`${name}\` is typed another way than zbc types it`)
    }
  }
  const own = (comment: Comment) => at(comment, " is a comment zbc's file does not have")
  const strange = theirs.outside.find((c) => !ours.outside.some((mine) => mine.text === c.text))
  if (strange) return own(strange)

  /** Comments of the project's inside the type. */
  const added = theirs.inside.filter(
    (c) => !ours.inside.some((mine) => mine.owner === c.owner && mine.text === c.text),
  )
  // On no key that was ever added: no release could make these go with a typed one.
  const stuck = added.find((c) => !c.owner || !ADDED_IN[c.owner])
  if (stuck) return own(stuck)

  const lacked = (name: string) => {
    const since = ADDED_IN[name]
    return !!since && !!vendored && compareVersions(vendored, since) < 0
  }
  const gone = [...ours.members.keys()].find(
    (name) => !theirs.members.has(name) && (!ADDED_IN[name] || (vendored && !lacked(name))),
  )
  if (gone) {
    return {
      stops: `\`${gone}\` is not in it, though the release it was vendored from had it: replacing the file would bring it back`,
    }
  }
  const keys = [...theirs.members.keys()]
  if (!vendored && keys.some((name) => ADDED_IN[name])) {
    return {
      stops:
        'nothing says which release it was vendored from (.zbc-vendor.json is missing or names none), so a key typed into it cannot be told from one of ours',
    }
  }
  const old = added.find((c) => !lacked(c.owner!))
  if (old) return own(old)
  if (!keys.some(lacked)) {
    return { stops: 'it types no key that the release it was vendored from lacked' }
  }
  return { comments: added.map((c) => c.text) }
}
