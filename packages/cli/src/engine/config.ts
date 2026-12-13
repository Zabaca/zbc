import { legacyConfigEphemeral } from '../../templates/infra/src/define-module'
import type { ModuleInstance } from '../../templates/infra/src/types'

/**
 * An instance's config, read by its module's schema, refusing any setting the
 * schema would drop.
 *
 * A module's `z.object` strips keys it does not declare, so a typo
 * (`workerSecret` for `workerSecrets`) or a key a fork of the module added and
 * a re-lay removed used to vanish: the apply went ahead without it and said
 * nothing. Every path that hands a config to a module body (apply, an
 * ephemeral's destroy, `zbc destroy`, `zbc run`) reads it here, so each one
 * refuses before the body runs.
 */
export function parseInstanceConfig(instance: ModuleInstance): unknown {
  const parsed = instance._definition.configSchema.parse(instance.config)
  const unknown = unknownSettings(instance, parsed)
  if (unknown.length > 0) throw new Error(unknownSettingsMessage(instance, unknown))
  return parsed
}

/**
 * The dotted path of every setting in the instance's config that the parsed
 * config does not carry: what the schema dropped.
 *
 * It compares the config as written with what the schema returned rather than
 * reading the schema, so it holds for any schema a module writes (unions,
 * defaults, records, nested objects) without knowing zod's internals. A record
 * keeps every key, so a record is never reported. Two shapes are not compared,
 * so a schema that reshapes its input is not mistaken for one that dropped a
 * setting: an array whose length the schema changed, and a value the schema
 * turned into something that is not a plain object. A key whose value is
 * `undefined` sets nothing and is not reported.
 */
export function unknownSettings(instance: ModuleInstance, parsed: unknown): string[] {
  const found: string[] = []
  walk(instance.config, parsed, [], found)
  // `ephemeral` in config is the pre-0.14 spelling, honoured by the engine for
  // the four modules that once declared it (`legacyConfigEphemeral`), and no
  // longer in their schemas. It is read, so it is not unknown.
  return legacyConfigEphemeral(instance.moduleName, instance.config)
    ? found.filter((path) => path !== 'ephemeral')
    : found
}

/** The refusal, naming the instance, its module and every setting dropped. */
export function unknownSettingsMessage(instance: ModuleInstance, unknown: string[]): string {
  const quoted = unknown.map((path) => `"${path}"`).join(', ')
  const lines = [
    `Instance "${instance.name}" (module "${instance.moduleName}") sets ${quoted}, which ` +
      `${unknown.length === 1 ? 'is not a setting' : 'are not settings'} of that module, ` +
      `so the apply would ignore ${unknown.length === 1 ? 'it' : 'them'}. ` +
      `Fix the spelling or remove ${unknown.length === 1 ? 'it' : 'them'}.`,
  ]
  if (unknown.includes('ephemeral')) {
    lines.push(`  "ephemeral" is set on the instance, beside "config", not inside it.`)
  }
  return lines.join('\n')
}

function walk(input: unknown, parsed: unknown, path: string[], found: string[]): void {
  if (Array.isArray(input)) {
    if (!Array.isArray(parsed) || parsed.length !== input.length) return
    input.forEach((item, i) => walk(item, parsed[i], [...path, String(i)], found))
    return
  }
  if (!isPlainObject(input) || !isPlainObject(parsed)) return
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue
    if (!Object.hasOwn(parsed, key)) {
      found.push([...path, key].join('.'))
      continue
    }
    walk(value, parsed[key], [...path, key], found)
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
