/**
 * A word as a name in a suggested command: a placeholder where it is blank or
 * begins with `-`, which copied back would be read as a flag or end the line and
 * leave the command the whole environment.
 */
export const offeredName = (word: string | undefined, slot = 'instance'): string => {
  const said = word?.trim()
  return said && !said.startsWith('-') ? word! : `<${slot}>`
}

/**
 * Refuse the positional arguments a command has no place for.
 *
 * citty fills the declared positionals from the front and ignores the rest
 * without a word, so `zbc apply production a b` applied `a`, dropped `b` and
 * exited 0. Every command that takes positionals calls this first in its `run`,
 * before anything is read or touched.
 */
export function refuseExtraArguments(
  /** `args` as citty hands it: `_` holds every positional, the declared ones too. */
  args: { _?: readonly unknown[] },
  /** How many positionals the command has a place for. */
  taken: number,
  /** The message for the ones left over: `ignored` is them, quoted, in words. */
  explain: (ignored: string, extra: string[]) => string,
): void {
  const extra = (args._ ?? []).slice(taken).map(String)
  if (extra.length === 0) return
  console.error(explain(extra.map((word) => `"${word}"`).join(', '), extra))
  process.exit(1)
}
