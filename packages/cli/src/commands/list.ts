import * as path from 'node:path'
import { defineCommand } from 'citty'
import { listActions, type ListedAction } from '../engine/actions'
import { checkConfigs, legacyEphemeral } from '../engine/check'
import { discoverInstances } from '../engine/discover'
import { describeDrift, recipientDrift } from '../engine/recipients'
import { isEphemeral, isRetained, resolveOrder } from '../engine/resolve'
import { refuseExtraArguments } from '../utils/extra-arguments'
import { findProjectRoot } from '../utils/find-project-root'
import { loadConfig } from '../utils/load-config'

/** One instance as `zbc list` reports it. The `--json` document is `{ env, instances }`. */
export interface ListedInstance {
  name: string
  module: string
  ephemeral: boolean
  /** Set `retain: true`: `zbc destroy` leaves it standing. See `InstanceOptions.retain`. */
  retain: boolean
  /** Whether `zbc destroy` reaches it: the module defines `destroy` and the instance is not retained. */
  destroyable: boolean
  imports: string[]
  /** Operator-invoked verbs the module declares — see `zbc run`. Usually empty. */
  actions: ListedAction[]
}

/**
 * What an environment declares, in the order the engine would apply it.
 *
 * The engine has always computed this — discovery and the topological sort run
 * on every apply — and has never had a way to say it out loud, so a consumer
 * reconciling live provider state against "what should exist" had to enumerate
 * the providers and guess the second half. Nothing here talks to a provider or
 * runs a module: it is the declaration, read.
 */
export const listCommand = defineCommand({
  meta: {
    name: 'list',
    description: 'List the module instances an environment declares, in dependency order',
  },
  args: {
    env: {
      type: 'positional',
      description: 'Environment name (e.g., production, preview)',
      required: true,
    },
    json: {
      type: 'boolean',
      description: 'Emit the listing as JSON on stdout',
      default: false,
    },
    check: {
      type: 'boolean',
      description:
        "Also read every instance's config with its module's schema, and exit non-zero if any is refused; " +
        'warn when secrets.yaml has other recipients than its .sops.yaml rule',
      default: false,
    },
  },
  async run({ args }) {
    refuseExtraArguments(
      args,
      1,
      (ignored) =>
        `zbc list takes an environment and nothing else: ${ignored} would be ignored. Nothing was listed.\n` +
        `zbc list ${args.env} lists every instance.`,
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
    const instances = await discoverInstances(envDir)
    const sorted = resolveOrder(instances, { envLabel: envDir })

    const listed: ListedInstance[] = sorted.map((instance) => ({
      name: instance.name,
      module: instance.moduleName,
      ephemeral: isEphemeral(instance),
      retain: isRetained(instance),
      destroyable: instance._definition.destroy !== undefined,
      imports: instance.imports.map((dep) => dep.name),
      actions: listActions(instance),
    }))

    // The failures go to stderr and the exit code, so stdout stays the listing
    // and `--json --check | jq` still reads a document.
    const failures = args.check ? await checkConfigs(sorted) : []
    const reportFailures = (): void => {
      if (!args.check) return
      // A warning: the exit code says whether an apply would take the configs.
      const drift = recipientDrift(projectRoot, envDir)
      if (drift) for (const line of describeDrift(drift)) console.error(line)
      for (const name of legacyEphemeral(sorted)) {
        console.error(
          `⚠ ${name}: \`ephemeral: true\` inside config is the old spelling, and a typecheck refuses it. Move it onto the instance, beside \`name\`.`,
        )
      }
      if (failures.length === 0) {
        console.error(`✓ every config in ${args.env} is one its module accepts`)
        return
      }
      for (const failure of failures) {
        console.error(`✗ ${failure.name} (${failure.module})`)
        for (const issue of failure.issues) console.error(`    ${issue}`)
      }
      console.error(
        `${failures.length} of ${sorted.length} instance(s) in ${args.env} would fail an apply on config alone.`,
      )
      process.exitCode = 1
    }

    if (args.json) {
      // No trailing prose: `zbc list --json | jq` is the point of the flag.
      process.stdout.write(`${JSON.stringify({ env: args.env, instances: listed }, null, 2)}\n`)
      reportFailures()
      return
    }

    if (listed.length === 0) {
      console.log(`No module instances declared in ${args.env}.`)
      reportFailures()
      return
    }

    for (const instance of listed) {
      const notes = [
        instance.ephemeral ? 'ephemeral' : '',
        instance.retain ? 'retain' : instance.destroyable ? 'destroyable' : 'no destroy',
        instance.imports.length > 0 ? `imports: ${instance.imports.join(', ')}` : '',
        instance.actions.length > 0
          ? `actions: ${instance.actions.map((action) => action.name).join(', ')}`
          : '',
      ].filter((note) => note.length > 0)
      console.log(`${instance.name.padEnd(24)} ${instance.module.padEnd(20)} ${notes.join('  ')}`)
    }
    reportFailures()
  },
})
