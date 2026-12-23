// Bun below 1.4.3 has a `spawnSync` that can spin for ever beside its exited
// child (oven-sh/bun#34069). The commands that start other programs say so.

const FIXED = '1.4.3'
const STARTS_PROGRAMS = new Set(['apply', 'destroy', 'plan', 'secret'])

/** The line to say before running `args` on Bun `version`, if there is one. */
export function oldBunWarning(args: string[], version: string): string | undefined {
  const command = args.find((word) => !word.startsWith('-'))
  if (command === undefined || !STARTS_PROGRAMS.has(command)) return undefined
  // A run asked for a result document is a script's, not a person's.
  if (args.some((word) => word === '--json' || word.startsWith('--json='))) return undefined
  if (Bun.semver.order(version, FIXED) >= 0) return undefined
  return (
    `⚠ Bun ${version}: a command that starts another program (sops, git, wrangler) can hang ` +
    `on this version. Upgrade to ${FIXED} or later (bun upgrade).`
  )
}
