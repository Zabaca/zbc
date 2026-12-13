/**
 * The words after a bare `--` on the command line, kept apart from the ones citty
 * parses. `zbc secret exec <env> -- <command>` hands them to a child as they
 * are: citty's help check (`rawArgs.includes('--help')`) reads the whole line,
 * so a child's own `--help` or `-h` would otherwise show zbc's usage instead of
 * running the child.
 */
let words: string[] = []

/**
 * Splits `argv` at its first `--` for the commands that pass a command line
 * through. Returns what citty should parse; the rest is read with `passthrough()`.
 * Every other command is returned untouched.
 */
export function splitPassthrough(argv: string[]): string[] {
  words = []
  if (argv[0] !== 'secret' || argv[1] !== 'exec') return argv
  const at = argv.indexOf('--')
  if (at === -1) return argv
  words = argv.slice(at + 1)
  return argv.slice(0, at)
}

export function passthrough(): string[] {
  return words
}
