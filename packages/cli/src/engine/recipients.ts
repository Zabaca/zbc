import * as fs from 'node:fs'
import * as path from 'node:path'
import { parse as parseYaml } from 'yaml'

/**
 * A secrets file whose age recipients are not the ones its rule in .sops.yaml
 * names. Read from the two files' public keys: nothing is opened, so no private
 * key is needed.
 *
 * sops takes .sops.yaml from the folder it runs in, so a file encrypted by a
 * script run elsewhere (`sops -e --filename-override`, with no `--config`) gets
 * that folder's recipients, and nothing says so until a key the rule promises
 * is asked to open it.
 */
export interface RecipientDrift {
  /** Both relative to the project root. */
  file: string
  config: string
  /** Recipients the rule names and the file does not have, and the reverse. */
  missing: string[]
  extra: string[]
}

/**
 * The nearest .sops.yaml, from the project up to the root of its repository and
 * no further: one above that is another project's. In no repository, only the
 * project's own.
 */
export function findSopsConfig(projectRoot: string): string | undefined {
  const project = path.resolve(projectRoot)
  let top = project
  while (!fs.existsSync(path.join(top, '.git')) && path.dirname(top) !== top) {
    top = path.dirname(top)
  }
  // Ran to the top of the disk without one: the project is in no repository.
  if (!fs.existsSync(path.join(top, '.git'))) top = project
  for (let dir = project; ; dir = path.dirname(dir)) {
    const config = path.join(dir, '.sops.yaml')
    if (fs.existsSync(config)) return config
    if (dir === top) return undefined
  }
}

interface KeyGroup {
  age?: unknown
  merge?: KeyGroup[]
}

interface CreationRule extends KeyGroup {
  path_regex?: string
  key_groups?: KeyGroup[]
}

/** `age:` as sops reads it: a comma-separated string, or a list. */
const listed = (age: unknown): string[] =>
  (typeof age === 'string' ? age.split(',') : Array.isArray(age) ? age.map(String) : [])
    .map((key) => key.trim())
    .filter(Boolean)

const groupKeys = (group: KeyGroup): string[] => [
  ...listed(group.age),
  ...(group.merge ?? []).flatMap(groupKeys),
]

/**
 * The first rule that matches, as sops picks it. A pattern this cannot read (Go
 * takes some that JavaScript does not) ends the search: a later rule may not be
 * the one.
 */
function ruleFor(rules: CreationRule[], file: string): CreationRule | undefined {
  for (const rule of rules) {
    if (!rule.path_regex) return rule
    try {
      if (new RegExp(rule.path_regex, 'u').test(file)) return rule
    } catch {
      return undefined
    }
  }
  return undefined
}

/** An ssh recipient's trailing comment is not part of the key. */
const keyOf = (recipient: string): string =>
  recipient.startsWith('ssh-') ? recipient.split(/\s+/).slice(0, 2).join(' ') : recipient

/** Keys of a rule that name something to encrypt to, other than `age:`. */
const OTHER_RECIPIENTS = [
  'pgp',
  'kms',
  'gcp_kms',
  'azure_keyvault',
  'hc_vault_transit_uri',
  'hckms',
  'key_groups',
]

/**
 * Whether the rule `configPath` has for `secretsPath` still waits for its age
 * key: it names none, or names something that is not one. The `.sops.yaml`
 * `init` writes is the second: its placeholder sits inside a block scalar, so
 * sops reads it as recipients and says only "unknown recipient type".
 */
export function awaitsAgeKey(configPath: string, secretsPath: string): boolean {
  try {
    const config = parseYaml(fs.readFileSync(configPath, 'utf8'))
    const rule = ruleFor(
      config?.creation_rules ?? [],
      path.relative(path.dirname(configPath), path.resolve(secretsPath)).split(path.sep).join('/'),
    )
    if (!rule) return false
    const keys = rule.key_groups ? rule.key_groups.flatMap(groupKeys) : listed(rule.age)
    if (keys.some((key) => !/^(age1|ssh-)/.test(key))) return true
    return keys.length === 0 && 'age' in rule && !OTHER_RECIPIENTS.some((kind) => kind in rule)
  } catch {
    // A file that cannot be read is sops's to report.
    return false
  }
}

/**
 * How `envDir`'s secrets.yaml differs from its rule, or undefined: the two
 * agree, or there is nothing to compare (no .sops.yaml, a file that is not
 * encrypted, no rule for it, a rule that names no age key).
 */
export function recipientDrift(projectRoot: string, envDir: string): RecipientDrift | undefined {
  const secretsPath = path.join(path.resolve(envDir), 'secrets.yaml')
  const configPath = findSopsConfig(projectRoot)
  if (!configPath || !fs.existsSync(secretsPath)) return undefined

  // A parser's message quotes the line it stopped on, which in a plaintext
  // file is a secret, so a file that cannot be read is passed over in silence.
  try {
    const held = parseYaml(fs.readFileSync(secretsPath, 'utf8'))?.sops
    if (!held) return undefined
    const config = parseYaml(fs.readFileSync(configPath, 'utf8'))
    const rule = ruleFor(
      config?.creation_rules ?? [],
      path.relative(path.dirname(configPath), secretsPath).split(path.sep).join('/'),
    )
    if (!rule) return undefined
    const named = new Set(
      (rule.key_groups ? rule.key_groups.flatMap(groupKeys) : listed(rule.age)).map(keyOf),
    )
    if (named.size === 0) return undefined
    const has = new Set(
      [held, ...(held.key_groups ?? [])]
        .flatMap((group: { age?: Array<{ recipient: string }> }) => group.age ?? [])
        .map((entry) => keyOf(entry.recipient.trim())),
    )
    const missing = [...named].filter((key) => !has.has(key))
    const extra = [...has].filter((key) => !named.has(key))
    if (missing.length === 0 && extra.length === 0) return undefined
    return {
      file: path.relative(projectRoot, secretsPath),
      config: path.relative(projectRoot, configPath),
      missing,
      extra,
    }
  } catch {
    return undefined
  }
}

/** The warning, one line each. */
export function describeDrift({ file, config, missing, extra }: RecipientDrift): string[] {
  return [
    `⚠ ${file} is encrypted to other keys than its rule in ${config} names.`,
    ...(missing.length > 0 ? [`    in the rule, not in the file: ${missing.join(', ')}`] : []),
    ...(extra.length > 0 ? [`    in the file, not in the rule: ${extra.join(', ')}`] : []),
    "  If the rule is right, re-wrap the file from the project's folder, with a key that opens it now:",
    `    sops --config ${config} updatekeys ${file}`,
  ]
}
