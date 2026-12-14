import { describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'

/**
 * One number per ADR in a folder. Two branches that each took the next number
 * collided when the second merged (0013 and 0016 were each used twice until
 * 2026-12-14), and a link to "ADR-0013" then named two documents.
 */

const REPO = path.resolve(import.meta.dir, '../../..')
const FOLDERS = ['docs/adr', 'packages/agent/docs/adr', 'packages/agentgit/docs/adr']

describe('ADR numbers', () => {
  for (const folder of FOLDERS) {
    const dir = path.join(REPO, folder)
    if (!fs.existsSync(dir)) continue
    test(`${folder} uses each number once`, () => {
      const byNumber = new Map<string, string[]>()
      for (const name of fs.readdirSync(dir)) {
        const m = /^(\d{4})-.*\.md$/.exec(name)
        if (m?.[1]) byNumber.set(m[1], [...(byNumber.get(m[1]) ?? []), name])
      }
      const duplicated = [...byNumber].filter(([, names]) => names.length > 1)
      expect(duplicated).toEqual([])
    })
  }
})
