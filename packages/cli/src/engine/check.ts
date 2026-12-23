import { legacyConfigEphemeral } from '../../templates/infra/src/define-module'
import type { ModuleInstance } from '../../templates/infra/src/types'
import { unknownSettings } from './config'

/** One instance whose config its module's schema refuses. */
export interface ConfigFailure {
  name: string
  module: string
  /** One line per issue: `path: message`, or the message alone at the root. */
  issues: string[]
}

/**
 * Every instance's config, read by its module's schema, with nothing applied.
 *
 * An apply parses each config as it reaches the instance, so a key a schema
 * refuses is reported after every instance before it has already been applied,
 * and one at a time. This is the same parse for the whole environment at once.
 * It reads no secret and no import: a rule that needs either is still the
 * apply's to find.
 */
export async function checkConfigs(instances: ModuleInstance[]): Promise<ConfigFailure[]> {
  const failures: ConfigFailure[] = []
  for (const instance of instances) {
    const parsed = await instance._definition.configSchema.safeParseAsync(instance.config)
    if (parsed.success) {
      // The apply refuses a setting the schema would drop (`parseInstanceConfig`),
      // so the check reports it too.
      const unknown = unknownSettings(instance, parsed.data)
      if (unknown.length > 0) {
        failures.push({
          name: instance.name,
          module: instance.moduleName,
          issues: unknown.map((path) => `${path}: not a setting of this module`),
        })
      }
      continue
    }
    failures.push({
      name: instance.name,
      module: instance.moduleName,
      issues: parsed.error.issues.map((issue: { path: Array<string | number>; message: string }) =>
        issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message,
      ),
    })
  }
  return failures
}

/**
 * Instances whose config still spells `ephemeral` the old way. The apply honours
 * it for the modules that once declared it, but their types no longer do, so a
 * typecheck refuses the file.
 */
export function legacyEphemeral(instances: ModuleInstance[]): string[] {
  return instances
    .filter((instance) => legacyConfigEphemeral(instance.moduleName, instance.config))
    .map((instance) => instance.name)
}
