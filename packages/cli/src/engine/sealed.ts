/**
 * Which values of a sops document are on disk unencrypted and were not meant to
 * be. What sops wrote is read with this before it takes a secrets file's place,
 * whatever sops's exit code or the rule it followed: `encrypted_regex: ^data$`
 * over a flat file of secrets is a successful encryption of none of them.
 */

/** A sops file's `sops` block: the settings that leave some values plain. */
export interface SopsSettings {
  unencrypted_suffix?: string
  encrypted_suffix?: string
  unencrypted_regex?: string
  encrypted_regex?: string
  unencrypted_comment_regex?: string
  encrypted_comment_regex?: string
}

/** sops's own, where a file or a rule names none. */
const DEFAULT_SUFFIX = '_unencrypted'

/**
 * Whether `settings` leaves the value under `keys` plain. A pattern Go takes and
 * JavaScript does not leaves nothing plain: the write is refused, not guessed.
 */
function leftPlain(keys: string[], settings: SopsSettings): boolean {
  const matches = (pattern: string) => {
    try {
      const regex = new RegExp(pattern)
      return keys.some((key) => regex.test(key))
    } catch {
      return undefined
    }
  }
  const ends = (suffix: string) => keys.some((key) => key.endsWith(suffix))
  if (settings.encrypted_suffix) return !ends(settings.encrypted_suffix)
  if (settings.encrypted_regex) return matches(settings.encrypted_regex) === false
  if (settings.unencrypted_regex) return matches(settings.unencrypted_regex) === true
  const suffix = settings.unencrypted_suffix ?? DEFAULT_SUFFIX
  return suffix !== '' && ends(suffix)
}

const at = (document: unknown, path: string[]): unknown =>
  path.reduce<any>((node, step) => node?.[step], document)

/**
 * The pattern of `settings` that decides what is plain and that only sops can
 * read: Go takes syntax JavaScript does not, `(?i)` above all.
 */
export function unreadablePattern(
  settings: SopsSettings,
): { setting: string; pattern: string } | undefined {
  for (const setting of ['encrypted_regex', 'unencrypted_regex'] as const) {
    const pattern = settings[setting]
    if (!pattern) continue
    try {
      RegExp(pattern)
    } catch {
      return { setting, pattern }
    }
  }
  return undefined
}

/** Why `settings` leaves the value at `path` plain, to follow "because". */
export function whyPlain(path: string[], settings: SopsSettings): string {
  const { encrypted_suffix, encrypted_regex, unencrypted_regex } = settings
  if (encrypted_suffix) return `its name does not end in the encrypted_suffix, ${encrypted_suffix}`
  if (encrypted_regex) return `encrypted_regex (${encrypted_regex}) does not match it`
  if (unencrypted_regex) return `unencrypted_regex (${unencrypted_regex}) matches it`
  if (settings.encrypted_comment_regex ?? settings.unencrypted_comment_regex) {
    return 'a comment setting leaves it so'
  }
  const suffix = settings.unencrypted_suffix ?? DEFAULT_SUFFIX
  return path.some((key) => key.endsWith(suffix))
    ? `its name ends in the unencrypted_suffix, ${suffix}`
    : 'its settings leave it so'
}

/** Every value of `document` that is not empty, its `sops` block apart, and its path. */
function leaves(document: unknown): [string[], unknown][] {
  const found: [string[], unknown][] = []
  const walk = (node: unknown, path: string[]) => {
    if (node === null || node === undefined || node === '') return
    if (typeof node === 'object') {
      for (const [step, value] of Object.entries(node)) walk(value, [...path, step])
    } else found.push([path, node])
  }
  for (const [key, value] of Object.entries((document ?? {}) as Record<string, unknown>)) {
    if (key !== 'sops') walk(value, [key])
  }
  return found
}

const isEncrypted = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith('ENC[AES256_GCM,')

/** The path of every value of `document` that is on disk as it reads. */
export const plainPaths = (document: unknown): string[][] =>
  leaves(document).flatMap(([path, value]) => (isEncrypted(value) ? [] : [path]))

/** The path of every value of `document` that sops holds as a date. */
export const datePaths = (document: unknown): string[][] =>
  leaves(document).flatMap(([path, value]) =>
    isEncrypted(value) && value.endsWith(',type:time]') ? [path] : [],
  )

/**
 * The dotted paths of `document`'s unencrypted values that `settings` does not
 * leave plain. `settings` is the file's own, and none for a file that was not
 * encrypted before: sops's default suffix is then all that leaves a value plain.
 * Which comment a value sits under cannot be read here, so a file whose
 * settings go by comments keeps plain only what `before` already held so.
 */
export function unsealed(
  document: unknown,
  settings: SopsSettings = {},
  before?: unknown,
): string[] {
  const byComment = settings.encrypted_comment_regex ?? settings.unencrypted_comment_regex
  const found: string[] = []
  const walk = (node: unknown, keys: string[], path: string[]) => {
    if (node === null || node === undefined || node === '') return
    if (typeof node === 'object') {
      const list = Array.isArray(node)
      for (const [step, value] of Object.entries(node)) {
        // A list's positions are not keys to sops.
        walk(value, list ? keys : [...keys, step], [...path, step])
      }
      return
    }
    if (typeof node === 'string' && node.startsWith('ENC[AES256_GCM,')) return
    if (byComment ? at(before, path) === node : leftPlain(keys, settings)) return
    found.push(path.join('.'))
  }
  for (const [key, value] of Object.entries((document ?? {}) as Record<string, unknown>)) {
    if (key !== 'sops') walk(value, [key], [key])
  }
  return found
}
