import * as path from 'node:path'
import { defineCommand } from 'citty'
import { deployInstance } from '../engine/app'
import { NOTHING_DONE } from '../utils/argument-faults'
import { refuseExtraArguments } from '../utils/extra-arguments'
import { findProjectRoot } from '../utils/find-project-root'
import { loadConfig } from '../utils/load-config'
import { cliBehindEngine, engineIsLinked, readStamp } from '../utils/vendor-stamp'
import pkg from '../../package.json' with { type: 'json' }

/** What `deploy`, `live` and `back` are asked for. */
export const appArgs = {
  env: {
    type: 'positional',
    description: 'Environment name (e.g., production, preview)',
    required: true,
  },
  app: { type: 'positional', description: 'Instance that deploys the app', required: true },
} as const

/**
 * The frame of `zbc deploy`, `zbc live` and `zbc back`: the last line on stdout is one
 * sentence that says what came of it, also when the command stops, because a
 * workflow quotes it. Everything else goes to stderr.
 */
export async function runAppCommand(
  command: 'deploy' | 'live' | 'back',
  args: { env: string; app: string; _?: readonly unknown[] },
  body: (projectRoot: string, envDir: string) => Promise<string>,
): Promise<void> {
  refuseExtraArguments(args, 2, (ignored) => {
    console.log(`zbc ${command} takes one app: ${NOTHING_DONE[command]}`)
    return `zbc ${command} takes one environment and one instance: ${ignored} would be ignored.`
  })

  // A module, an instance file or the engine may print: only the answer is stdout's.
  const { log, info } = console
  console.log = console.info = (...words: unknown[]) => console.error(...words)
  let sentence: string
  try {
    const projectRoot = await findProjectRoot()
    const config = await loadConfig(projectRoot)
    if (!config.environments.includes(args.env)) {
      throw new Error(
        `Unknown environment: "${args.env}". Available: ${config.environments.join(', ')}`,
      )
    }
    const behind = cliBehindEngine({
      cliVersion: pkg.version,
      stamp: await readStamp(projectRoot),
      engineIsLinked: await engineIsLinked(projectRoot),
      command,
    })
    if (behind) throw new Error(behind)
    const envDir = path.join(projectRoot, 'packages', 'infra', 'environments', args.env)
    sentence = await body(projectRoot, envDir)
  } catch (err) {
    process.exitCode = 1
    const message = err instanceof Error ? err.message : String(err)
    const detail = (err as { detail?: unknown } | null)?.detail
    if (typeof detail === 'string') console.error(detail)
    if (message.includes('\n')) console.error(message)
    sentence = message.replace(/\s+/g, ' ').trim()
  } finally {
    console.log = log
    console.info = info
  }
  console.log(sentence)
}

/**
 * `zbc deploy <env> <app>` — new code, and nothing else (ADR-0033). A command of
 * its own and not a flag of `apply`, because an older CLI passes over a flag.
 */
export const deployCommand = defineCommand({
  meta: {
    name: 'deploy',
    description: "Put the checkout's commit live in an app that is there, changing nothing else",
  },
  args: {
    ...appArgs,
    built: {
      type: 'boolean',
      description: 'Put live what an earlier step built, and run no build',
      default: false,
    },
  },
  async run({ args }) {
    await runAppCommand('deploy', args, (projectRoot, envDir) =>
      deployInstance(projectRoot, envDir, { env: args.env, app: args.app }, { built: args.built }),
    )
  },
})
