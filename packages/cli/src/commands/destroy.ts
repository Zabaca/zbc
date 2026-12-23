import * as path from 'node:path'
import { defineCommand } from 'citty'
import { findProjectRoot } from '../utils/find-project-root'
import { loadConfig } from '../utils/load-config'
import { DestroyIncomplete, destroyEnvironment } from '../engine/destroy'
import { offeredName, refuseExtraArguments } from '../utils/extra-arguments'

export const destroyCommand = defineCommand({
  meta: {
    name: 'destroy',
    description: 'Tear down every instance that defines destroy (reverse dependency order)',
  },
  args: {
    env: {
      type: 'positional',
      description: 'Environment name (e.g., preview)',
      required: true,
    },
    instance: {
      type: 'positional',
      description: 'Specific instance to destroy (omit to destroy the whole environment)',
      required: false,
    },
  },
  async run({ args }) {
    refuseExtraArguments(args, 2, (ignored, extra) =>
      [
        `zbc destroy takes one instance: ${ignored} would be ignored. Nothing was destroyed.`,
        'Destroy one per command, an instance before anything it imports:',
        ...[args.instance, ...extra].map(
          (name) => `  zbc destroy ${offeredName(args.env, 'env')} ${offeredName(name)}`,
        ),
      ].join('\n'),
    )

    const projectRoot = await findProjectRoot()
    const config = await loadConfig(projectRoot)

    if (!config.environments.includes(args.env)) {
      console.error(
        `Unknown environment: "${args.env}". Available: ${config.environments.join(', ')}`,
      )
      process.exit(1)
    }

    const envDir = path.join(projectRoot, 'packages', 'infra', 'environments', args.env)

    console.log(`Destroying ${args.env}${args.instance ? ` (instance: ${args.instance})` : ''}...`)
    try {
      await destroyEnvironment(projectRoot, envDir, args.instance)
    } catch (err) {
      // The list of what stands is the message; a stack under it says nothing.
      if (!(err instanceof DestroyIncomplete)) throw err
      console.error(`\n${err.message}`)
      process.exit(1)
    }
    console.log('\nDone.')
  },
})
