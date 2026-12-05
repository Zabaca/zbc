/**
 * Every row of `setting` under a key prefix, by the key's own index.
 *
 * `setting` is `key TEXT PRIMARY KEY`, compared byte for byte. `key LIKE 'prefix%'` cannot use that index (LIKE ignores case, the index does not), so SQLite read every row of the table for each lookup, and the
 * bridges' work requests make about fourteen of them every few seconds. The same rows are the range from the prefix up to, but not including, the prefix with its last character raised by one, and a range is
 * answered from the index, reading only the rows under the prefix.
 *
 * Written as `WHERE key >= ?1 AND key < ?2` with `...prefixRange(PREFIX)` as the first two bindings. It is the same answer as LIKE exactly while the prefix holds nothing LIKE treats specially (`%`, `_`) and no
 * letter whose case LIKE would ignore (every key of `setting` is written under a lower-case prefix), so a prefix that holds one is refused here and not given a range that would quietly answer differently.
 */

/** The first key under `prefix` and the first key past it. Throws for a prefix whose range would not be what `LIKE 'prefix%'` finds. */
export function prefixRange(prefix: string): [from: string, to: string] {
  if (prefix === '') throw new Error('A key prefix is not empty: the range would be the whole table.')
  for (const char of prefix) {
    const code = char.codePointAt(0) as number
    if (code < 0x20 || code > 0x7e)
      throw new Error(`The key prefix ${JSON.stringify(prefix)} holds a character outside printable ASCII.`)
    if (char === '%' || char === '_')
      throw new Error(`The key prefix ${JSON.stringify(prefix)} holds "${char}", which LIKE reads as a wildcard.`)
    if (char !== char.toLowerCase())
      throw new Error(
        `The key prefix ${JSON.stringify(prefix)} holds an upper-case letter, which LIKE would match in either case.`,
      )
  }
  const last = prefix.charCodeAt(prefix.length - 1)
  // The last printable character has no printable one above it; no prefix ends in it, so it is refused rather than given a bound that is not a character.
  if (last === 0x7e)
    throw new Error(`The key prefix ${JSON.stringify(prefix)} ends in "~", which has no character above it.`)
  return [prefix, `${prefix.slice(0, -1)}${String.fromCharCode(last + 1)}`]
}
