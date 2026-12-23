import type { ModuleInstance } from '../../templates/infra/src/types'
import type { InstanceRunOptions } from './apply'
import { discoverInstances } from './discover'
import { OutputsOutOfReach, withOnDemandImports } from './on-demand'
import { createReadinessGate } from './readiness'
import { isRetained, resolveOrder } from './resolve'
import { createSecretOutputRegistry, heldCredentials } from './secret-outputs'
import { loadRunSecrets, runWording, saying } from './secrets'
import { parseInstanceConfig } from './config'

export interface DestroyInstancesOptions extends InstanceRunOptions {
  /** Destroy only this instance — see the comment on the filter below. */
  target?: string
  /** Where the instances came from, for error messages. */
  envLabel?: string
}

/** An instance a destroy run was to delete and did not. */
export interface StillStanding {
  name: string
  moduleName: string
  /** What its destroy threw, or why it was not tried. Credentials redacted. */
  reason: string
  /** Running it again cannot remove this one: it is deleted in the provider. */
  byHand?: boolean
}

/**
 * Thrown once every instance that could be tried has been, so a run resolves
 * only when nothing it was to delete is left (ADR-0028).
 */
export class DestroyIncomplete extends Error {
  constructor(readonly standing: StillStanding[]) {
    const byHand = standing.filter((entry) => entry.byHand).length
    const again =
      byHand === 0
        ? ['Fix what failed and run it again.']
        : byHand < standing.length
          ? [
              'Fix what failed and run it again; that does not change what is to be deleted by hand.',
            ]
          : []
    super(
      [
        `zbc destroy did not finish: ${standing.length} instance(s) still stand.`,
        ...standing.map(
          ({ name, moduleName, reason }) =>
            `  ${moduleName}:${name}: ${reason.trim().replaceAll('\n', '\n    ')}`,
        ),
        ...again,
      ].join('\n'),
    )
    this.name = 'DestroyIncomplete'
  }
}

/**
 * The graph half of `zbc destroy`: pure over in-memory instances.
 *
 * A destroy that throws does not end the run. What that instance imports,
 * directly or through others, is left standing with it, since it still needs
 * them; everything else is tried. `DestroyIncomplete` names both at the end.
 */
export async function destroyInstances(
  instances: ModuleInstance[],
  opts: DestroyInstancesOptions,
): Promise<void> {
  const sorted = resolveOrder(instances, { envLabel: opts.envLabel, assertImports: false })
  let reversed = [...sorted].reverse()

  // Targeted destroy: tear down ONLY the named instance. Unlike apply, we do
  // NOT pull in the dependency closure, since a thing's dependencies are
  // usually shared infra you don't want destroyed alongside it. Without this filter,
  // `zbc destroy <env> <instance>` silently ignored the instance arg and
  // destroyed the entire environment.
  if (opts.target) {
    const found = reversed.find((i) => i.name === opts.target)
    if (!found) {
      throw new Error(
        `Instance "${opts.target}" not found. Available: ${instances.map((i) => i.name).join(', ')}`,
      )
    }
    reversed = [found]
  }

  const retained = new Set(instances.filter(isRetained).map((i) => i.name))

  // Outputs of instances applied on demand, shared across the whole run: a
  // credential minted for one teardown is the same credential for the next.
  const outputs = new Map<string, unknown>()
  // …and so is the proof that it works. Same gate for the same reason — and the
  // same registry, because this path APPLIES instances on demand and so mints
  // exactly the credentials the apply path does.
  const registry = opts.secretOutputs ?? createSecretOutputRegistry()
  const runOpts: DestroyInstancesOptions = {
    ...opts,
    secretOutputs: registry,
    gate: opts.gate ?? createReadinessGate({ redact: (text) => registry.redactText(text) }),
  }

  const byName = new Map(instances.map((i) => [i.name, i]))
  const standing: StillStanding[] = []
  /** Instances something still standing needs, each by the name of its importer. */
  const needed = new Map<string, string>()
  /** Destroys that running again cannot get further with. */
  const byHand = new Set<string>()
  /** Instances this run applied on demand, each by the destroy that asked. */
  const applied = new Map<string, string>()
  // Reverse order puts every importer ahead of what it imports, so by the time
  // an instance is reached everything that could need it has been tried. An
  // instance with no destroy, or a retained one, passes the hold on: it stands,
  // and still needs what it imports.
  const holdImportsOf = (instance: ModuleInstance): void => {
    for (const dep of instance.imports) {
      if (needed.has(dep.name)) continue
      needed.set(dep.name, instance.name)
      holdImportsOf(byName.get(dep.name) ?? dep)
    }
  }

  for (const instance of reversed) {
    // Before the destroy lookup, because a retained instance has none: the
    // operator is owed the reason, and a request to destroy THIS instance by
    // name is refused rather than reported as a skip that reads like success.
    if (isRetained(instance)) {
      if (opts.target) {
        throw new Error(
          `Instance "${instance.name}" sets retain: zbc destroy never deletes it. Remove retain ` +
            `in a reviewed change first, or delete the resource in the provider by hand.`,
        )
      }
      console.log(`⊘ ${instance.moduleName}:${instance.name} is retained, not destroyed`)
      continue
    }

    const { destroy } = instance._definition
    // What this run brought up for a destroy that then failed is named below,
    // whether or not it could be taken down: it may well be a live credential.
    const asker = needed.has(instance.name) ? applied.get(instance.name) : undefined
    const broughtUp = asker && `this run applied it for ${asker}'s destroy, so it is live`
    if (!destroy) {
      console.log(`⊘ ${instance.moduleName}:${instance.name} has no destroy, skipping`)
      if (broughtUp) {
        const reason = `${broughtUp}; it has no destroy`
        standing.push({
          name: instance.name,
          moduleName: instance.moduleName,
          reason,
          byHand: byHand.has(needed.get(instance.name)!),
        })
      }
      continue
    }

    const importer = needed.get(instance.name)
    if (importer !== undefined) {
      const reason = [`not tried, because ${importer} still stands and imports it`, broughtUp]
        .filter(Boolean)
        .join('; ')
      console.log(`\n⊘ ${instance.moduleName}:${instance.name} left standing: ${reason}`)
      standing.push({
        name: instance.name,
        moduleName: instance.moduleName,
        reason,
        byHand: byHand.has(importer),
      })
      continue
    }

    // On-demand apply is a FULL-environment privilege. In that run whatever it
    // applies comes later in the same pass (an import sorts before its
    // importer, so it sorts after it in reverse) and is torn down there, unless
    // the destroy that needed it failed, and then it is named as standing. A
    // targeted destroy has no such pass: it would provision shared infra and
    // walk away.
    try {
      const validatedConfig = parseInstanceConfig(instance)

      console.log(`\n→ ${instance.moduleName}:${instance.name}`)

      await withOnDemandImports(
        instance,
        runOpts,
        outputs,
        {
          onDemand: !opts.target,
          asker: `${instance.name}'s destroy`,
          refuse: (ref, field) =>
            [
              `"${instance.name}" cannot be destroyed by name: its destroy reads an output of ` +
                `"${ref.from}" (${field}), and outputs are not kept between runs.`,
              BY_HAND,
              // Said only where a whole environment destroy would in fact apply
              // it: the declared import, which need not be among `instances`.
              ...(holdsCredential(instance.imports.find((dep) => dep.name === ref.from)!)
                ? []
                : [
                    `Only a destroy of the whole environment applies "${ref.from}" on demand, and ` +
                      `that destroys every instance there that can be destroyed, not only "${instance.name}".`,
                  ]),
            ].join(' '),
          // A retained import is applied like any other (its apply adopts the
          // live resource), but this run will not tear it down, so the line
          // must not say it will.
          afterApply: (name) => {
            applied.set(name, instance.name)
            if (retained.has(name)) {
              return `✓ ${name} applied, because ${instance.name}'s destroy reads it; it is retained, so this run leaves it standing`
            }
            const fate = byName.get(name)?._definition.destroy
              ? 'destroyed below unless something left standing imports it'
              : 'it has no destroy, so it stays'
            return `✓ ${name} applied, because ${instance.name}'s destroy needs it; ${fate}`
          },
        },
        (ctx) => destroy(validatedConfig, ctx),
      )
    } catch (err) {
      // Every failure that leaves this call (the module's own, and an
      // on-demand apply's) can be carrying a credential this run just minted.
      // The reason is all that is kept of it, scrubbed.
      const outOfReach = err instanceof OutputsOutOfReach
      let reason = registry.redactText(err instanceof Error ? err.message : String(err))
      // A targeted refusal says so itself.
      if (outOfReach && !opts.target) reason += ` ${BY_HAND}`
      if (outOfReach) byHand.add(instance.name)
      console.log(`✗ ${instance.moduleName}:${instance.name} was NOT destroyed`)
      standing.push({
        name: instance.name,
        moduleName: instance.moduleName,
        reason,
        byHand: outOfReach,
      })
      holdImportsOf(instance)
      continue
    }

    console.log(`✓ ${instance.moduleName}:${instance.name} destroyed`)
  }

  // Scrubbed again: a credential minted after a reason was recorded may be in it.
  if (standing.length > 0) {
    throw new DestroyIncomplete(
      standing.map((entry) => ({ ...entry, reason: registry.redactText(entry.reason) })),
    )
  }
}

/**
 * The way out for an instance no run can destroy. Its file goes too: a later
 * destroy of the environment would be refused over it, its resource gone or not.
 */
const BY_HAND = 'Delete it in the provider by hand, and remove its instance file.'

/** Whether applying this on demand could rotate a value held outside the run. */
const holdsCredential = (instance: ModuleInstance): boolean =>
  heldCredentials(instance).length > 0 || instance.imports.some(holdsCredential)

/** The I/O half: discover the environment's instances, decrypt its secrets, destroy. */
export async function destroyEnvironment(
  projectRoot: string,
  envDir: string,
  target?: string,
): Promise<void> {
  const instances = await discoverInstances(envDir)
  const secrets = await loadRunSecrets(envDir)
  const say = await runWording(envDir)
  await saying(say, destroyInstances(instances, { secrets, projectRoot, target, envLabel: envDir }))
}
