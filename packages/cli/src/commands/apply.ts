import * as path from 'node:path'
import { defineCommand } from 'citty'
import { findProjectRoot } from '../utils/find-project-root'
import { loadConfig } from '../utils/load-config'
import { applyEnvironment } from '../engine/apply'
import { instanceTarget } from '../utils/instance-target'
import { isVendorMode } from '../utils/subtree'
import { engineIsLinked, readStamp, vendorVintage } from '../utils/vendor-stamp'
import pkg from '../../package.json' with { type: 'json' }

export const applyCommand = defineCommand({
  meta: {
    name: 'apply',
    description: 'Apply infrastructure for an environment',
  },
  args: {
    env: {
      type: 'positional',
      description: 'Environment name (e.g., production, preview)',
      required: true,
    },
    instance: {
      type: 'positional',
      description: 'Specific instance to apply (+ its dependencies)',
      required: false,
    },
    only: {
      type: 'string',
      description: 'Comma-separated instances to apply (+ their dependencies)',
      required: false,
    },
    json: {
      type: 'string',
      description:
        'Write the apply result (instance outputs) as JSON to this path. Declared secret outputs are written as [redacted]; treat the file as sensitive regardless.',
      required: false,
    },
  },
  async run({ args }) {
    const target = instanceTarget('apply', args)

    const projectRoot = await findProjectRoot()

    // Say what engine this project is on before anything runs. Three consumers
    // reimplemented shipped engine features because nothing ever told them.
    const vintage = vendorVintage({
      vendorMode: await isVendorMode(projectRoot),
      cliVersion: pkg.version,
      stamp: await readStamp(projectRoot),
      engineIsLinked: await engineIsLinked(projectRoot),
    })
    for (const line of vintage.warnings) console.warn(line)

    const config = await loadConfig(projectRoot)

    if (!config.environments.includes(args.env)) {
      console.error(
        `Unknown environment: "${args.env}". Available: ${config.environments.join(', ')}`,
      )
      process.exit(1)
    }

    const envDir = path.join(projectRoot, 'packages', 'infra', 'environments', args.env)

    // A path, not a flag on stdout: modules run child processes with inherited
    // stdio (the cloudflare and fly build steps), so stdout is not a channel
    // this CLI controls and could never be promised to hold only JSON.
    if (args.json !== undefined && (typeof args.json !== 'string' || args.json.length === 0)) {
      console.error('--json needs a path to write the result document to.')
      process.exit(1)
    }

    const scope = target ? ` (instance: ${[target].flat().join(', ')})` : ''
    console.log(`Applying ${args.env}${scope}...`)
    const result = await applyEnvironment(projectRoot, envDir, target)

    if (args.json) {
      // Written only once the apply has finished: a document listing half an
      // environment reads exactly like one listing all of it.
      const jsonPath = path.resolve(process.cwd(), args.json)
      const document = { env: args.env, instances: result.instances }
      try {
        await Bun.write(jsonPath, `${JSON.stringify(document, null, 2)}\n`)
      } catch (err) {
        // The apply already happened. Saying so is the difference between "the
        // deploy failed" and "the deploy worked and I could not tell you what
        // it produced" — one of those is a rollback and the other is a path.
        console.error(
          `Applied ${args.env}, but could not write ${args.json}: ${(err as Error).message}`,
        )
        process.exit(1)
      }
      console.log(`\nWrote ${args.json}`)
    }

    console.log('\nDone.')
  },
})
