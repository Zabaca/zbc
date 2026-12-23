import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { loadConfig } from './load-config'

/**
 * Load every environment on what was just written, with `zbc list --check`, so
 * an update that left an instance unable to load says so itself instead of the
 * next apply. It reads no secret and calls no provider. Each environment is a
 * fresh process, since this one may hold the modules as they were.
 */

const CLI = path.resolve(import.meta.dir, '../index.ts')

const installed = (projectRoot: string) =>
  ['node_modules', 'packages/infra/node_modules'].some((dir) =>
    fs.existsSync(path.join(projectRoot, dir)),
  )

/** What to show of a failed or warning run: its marked lines, or its last ones. */
function complaint(output: string): string[] {
  const lines = output.split('\n').map((line) => line.trimEnd())
  const marked = lines.filter((line) => /^(✗|⚠| {4}\S)|error/i.test(line))
  const shown = marked.length > 0 ? marked : lines.filter(Boolean).slice(-4)
  return shown.filter((line) => !/^\[error\] \w+Message \{\}/.test(line)).slice(0, 8)
}

/** Steps for the report: none when every environment loads and nothing is deprecated. */
export async function checkEnvironments(projectRoot: string): Promise<string[]> {
  if (!installed(projectRoot)) {
    return [
      'Nothing is installed, so no environment was loaded. After `bun install`: zbc list <env> --check',
    ]
  }
  let environments: string[]
  try {
    environments = ((await loadConfig(projectRoot)).environments ?? []).filter((env) =>
      fs.existsSync(path.join(projectRoot, 'packages/infra/environments', env)),
    )
  } catch (err) {
    return [`zbc.config.ts does not load: ${(err as Error).message}`]
  }
  const steps: string[] = []
  for (const env of environments) {
    const run = spawnSync(process.execPath, [CLI, 'list', env, '--check'], {
      cwd: projectRoot,
      encoding: 'utf8',
      timeout: 120_000,
    })
    const warned = run.stderr.split('\n').some((line) => line.startsWith('⚠'))
    if (run.status === 0 && !warned) continue
    const head =
      run.status === 0
        ? `zbc list ${env} --check passes with a warning:`
        : `zbc list ${env} --check fails now; fix it before the next apply:`
    steps.push([head, ...complaint(`${run.stderr}\n`)].join('\n'))
  }
  return steps
}
