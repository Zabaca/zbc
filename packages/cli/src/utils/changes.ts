import * as fs from 'node:fs'
import * as path from 'node:path'
import { compareVersions } from './vendor-stamp'

/**
 * What a project has to read before it applies with a newer version: the
 * CHANGELOG this CLI ships, cut to the entries after the one it was on. The
 * file holds only releases that change behaviour, so every entry counts.
 */

export const CHANGELOG_URL = 'https://github.com/Zabaca/zbc/blob/main/packages/cli/CHANGELOG.md'

export interface Change {
  version: string
  headlines: string[]
}

export function changelogPath(): string {
  return path.resolve(import.meta.dir, '../../CHANGELOG.md')
}

const flat = (text: string) => text.replace(/\s+/g, ' ').trim()

/** An entry's bold leads and `###` headings; a plain entry's first sentence. */
function headlines(body: string): string[] {
  const found: string[] = []
  for (const block of body.split(/\n\s*\n|\n(?=### )/)) {
    const text = block.trim()
    const heading = /^### (.+)/.exec(text)
    if (heading) found.push(flat(heading[1]!))
    const bold = /^\*\*([\s\S]+?)\*\*/.exec(heading ? text.slice(heading[0].length).trim() : text)
    if (bold) found.push(flat(bold[1]!))
  }
  if (found.length > 0) return found
  const first = flat(body.trim().split(/\n\s*\n/)[0] ?? '')
  return first ? [/^.*?[.:](?=\s|$)/.exec(first)?.[0] ?? first] : []
}

/** The entries newer than `from` (all of them when it is unknown), newest first. */
export function changesSince(markdown: string, from: string | null): Change[] {
  return markdown
    .split(/^## /m)
    .slice(1)
    .flatMap((section) => {
      const [title = '', ...body] = section.split('\n')
      const version = title.trim()
      const newer =
        version === 'Unreleased' ||
        (/^\d+\.\d+\.\d+$/.test(version) && (from === null || compareVersions(version, from) > 0))
      return newer ? [{ version, headlines: headlines(body.join('\n')) }] : []
    })
}

export function readChanges(from: string | null): Change[] {
  try {
    return changesSince(fs.readFileSync(changelogPath(), 'utf8'), from)
  } catch {
    return []
  }
}
