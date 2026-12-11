import { afterEach, describe, expect, test } from 'bun:test'
import { execSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { SOURCE_FILE, templateCommit } from './template-source'

/**
 * Which commit the templates a CLI carries are. Real git over throwaway
 * repositories, as the other vendoring tests have: the cases that matter are
 * the ones where git would answer about the WRONG repository.
 */

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true })
})

function sh(cwd: string, cmd: string): string {
  return execSync(cmd, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

/** A repository holding `packages/cli/templates/` at `where`, one commit deep. */
function repoWithTemplates(where = 'packages/cli/templates'): { top: string; templates: string } {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'template-source-'))
  roots.push(top)
  sh(top, 'git init -q -b main')
  sh(top, 'git config user.email t@t && git config user.name t && git config commit.gpgsign false')
  const templates = path.join(top, where)
  fs.mkdirSync(path.join(templates, 'apps/demo'), { recursive: true })
  fs.writeFileSync(path.join(templates, 'apps/demo/index.ts'), 'export const demo = 1\n')
  sh(top, 'git add -A && git commit -qm templates')
  return { top, templates }
}

describe('the commit the templates are', () => {
  test("a published CLI's source.json says it, and git is not asked", () => {
    const { templates } = repoWithTemplates()
    const published = 'b'.repeat(40)
    fs.writeFileSync(path.join(templates, SOURCE_FILE), JSON.stringify({ commit: published }))
    expect(templateCommit(templates)).toBe(published)
  })

  test('a checkout of zbc itself answers with its HEAD when the templates are as it committed them', () => {
    const { top, templates } = repoWithTemplates()
    expect(templateCommit(templates)).toBe(sh(top, 'git rev-parse HEAD'))
  })

  test('templates that differ from HEAD are not any commit, so none is named', () => {
    const { templates } = repoWithTemplates()
    fs.writeFileSync(path.join(templates, 'apps/demo/index.ts'), 'export const demo = 2\n')
    expect(templateCommit(templates)).toBeUndefined()
  })

  test("a CLI installed inside a consumer's repository does not name the consumer's commit", () => {
    // Where `bunx` and `bun add` put it: under node_modules, in somebody else's repository.
    const { templates } = repoWithTemplates('node_modules/@zabaca/zbc/templates')
    expect(templateCommit(templates)).toBeUndefined()
  })

  test('a source.json that is not a commit falls through to nothing, not to a guess', () => {
    const { templates } = repoWithTemplates('node_modules/@zabaca/zbc/templates')
    fs.writeFileSync(path.join(templates, SOURCE_FILE), JSON.stringify({ commit: 'main' }))
    expect(templateCommit(templates)).toBeUndefined()
    fs.writeFileSync(path.join(templates, SOURCE_FILE), '{not json')
    expect(templateCommit(templates)).toBeUndefined()
  })

  test('templates outside any git work tree name nothing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'template-source-bare-'))
    roots.push(dir)
    expect(templateCommit(dir)).toBeUndefined()
  })
})
