import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import * as path from 'node:path'

/**
 * `bun test` strips types without reading them, so without this a type error in
 * the CLI passes every check. The templates are checked through
 * `packages/infra`; what of them `src/` imports is compiled here too.
 */
const CLI = path.join(import.meta.dir, '..')

test('the types of the CLI check', () => {
  // The installed compiler, by path: `bunx` would fetch one where none is.
  const typescript = path.dirname(Bun.resolveSync('typescript/package.json', CLI))
  const run = spawnSync(
    process.execPath,
    [path.join(typescript, 'bin/tsc'), '--noEmit', '-p', 'tsconfig.json'],
    { cwd: CLI, encoding: 'utf8' },
  )
  // The words first, so that a failure shows them.
  expect(`${run.stdout}${run.stderr}`).toBe('')
  expect(run.status).toBe(0)
}, 120_000)
