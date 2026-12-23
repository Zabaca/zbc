import type { ArgsDef, CommandDef } from 'citty'

/**
 * A flag no command declares, and a name that is empty: both refused before
 * citty runs.
 *
 * citty 0.1.6 takes any flag. One nobody declares is put aside, with the word
 * after it, so `zbc destroy <env> --only a` tore down the whole environment. An
 * empty positional reads as an absent one to every command, so
 * `zbc destroy <env> "$NAME"` with NAME unset did the same.
 *
 * The line is read the way citty's parser reads it, so that nothing it
 * understands is refused: which flag takes the next word, which hands it back
 * as a positional, and which spellings reach a declared flag at all.
 */

/** A flag as it was typed, matched against what the command declares. */
export interface ReadFlag {
  /** As typed, without any `=value`: a value is never repeated back. */
  written: string
  /** The declared name it reaches, or undefined when it reaches none. */
  declared?: string
  /** What it was given. Undefined when nothing was. */
  value?: string
}

export interface ReadArguments {
  flags: ReadFlag[]
  positionals: string[]
}

/** The flags whose values name something, so an empty one names nothing. */
const NAME_FLAGS = new Set(['env', 'only', 'overwrite-module'])

/** What did not happen, by the command that was asked. */
export const NOTHING_DONE: Record<string, string> = {
  apply: 'Nothing was applied.',
  destroy: 'Nothing was destroyed.',
  run: 'Nothing was run.',
  list: 'Nothing was listed.',
  add: 'Nothing was added.',
  init: 'Nothing was scaffolded.',
  update: 'Nothing was updated.',
  'secret request': 'Nothing was requested.',
  'secret get': 'Nothing was printed.',
  'secret exec': 'Nothing was run.',
  'secret open': 'Nothing was printed.',
  'secret list': 'Nothing was listed.',
  'secret edit': 'Nothing was opened.',
  'secret broker': 'Nothing was done.',
  'secret _editor': 'Nothing was done.',
}

const POSITIONAL_NAMES: Record<string, string> = {
  env: 'environment name',
  instance: 'instance name',
  action: 'action name',
  module: 'module name',
  project: 'project name',
  app: 'app name',
  keys: 'key name',
  key: 'key name',
  file: 'file name',
}

const camelCase = (name: string): string =>
  name.replace(/-(\w)/g, (_match, letter: string) => letter.toUpperCase())

/**
 * The spellings that reach a declared flag. citty also reads a kebab-case flag
 * in camelCase, but only when it has no default: a default is found first, and
 * the camelCase word is then ignored.
 */
function spellings(args: ArgsDef): Map<string, string> {
  const found = new Map<string, string>()
  for (const [name, def] of Object.entries(args)) {
    if (def.type === 'positional') continue
    found.set(name, name)
    for (const alias of [(def as { alias?: string | string[] }).alias ?? []].flat()) {
      found.set(alias, name)
    }
    if (def.default === undefined) found.set(camelCase(name), name)
  }
  return found
}

/** Split a command's words into flags and positionals, as citty's parser does. */
export function readArguments(argv: string[], args: ArgsDef): ReadArguments {
  const known = spellings(args)
  const isBoolean = (spelled: string): boolean => args[spelled]?.type === 'boolean'
  const flags: ReadFlag[] = []
  const positionals: string[] = []

  for (let i = 0; i < argv.length; i++) {
    const word = argv[i]!
    if (word === '--') {
      positionals.push(...argv.slice(i + 1))
      break
    }
    const dashes = word.length - word.replace(/^-+/, '').length
    if (dashes === 0) {
      positionals.push(word)
      continue
    }
    const body = word.slice(dashes)

    // `--no-x` sets x to false and takes no value. Only a boolean has a use for it.
    if (body.startsWith('no-')) {
      const name = known.get(body.slice(3))
      flags.push({ written: word, declared: name && isBoolean(name) ? name : undefined })
      continue
    }

    const equals = body.indexOf('=')
    const spelled = equals === -1 ? body : body.slice(0, equals)
    let value = equals === -1 ? undefined : body.slice(equals + 1)
    let taken = false
    // An empty `=` value makes the parser take the next word, as a bare flag does.
    if (!value && i + 1 < argv.length && !argv[i + 1]!.startsWith('-')) {
      taken = true
      i++
    }
    // One dash, or three, is a cluster of one-letter flags.
    const letters = dashes === 2 ? [spelled] : [...spelled]
    const reached = letters.map((letter) => known.get(letter))
    const declared = reached.every(Boolean) ? reached.at(-1) : undefined

    // A boolean hands back a word that is neither true nor false.
    const given = taken ? argv[i]! : value
    if (isBoolean(spelled) && given && given !== 'true' && given !== 'false') {
      positionals.push(given)
    } else if (isBoolean(spelled) && taken && given === '') {
      positionals.push('')
    }
    // `--flag=` is an empty value, whatever the parser then takes for it.
    if (equals === -1 && taken) value = argv[i]!

    flags.push({ written: word.slice(0, dashes + spelled.length), declared, value })
  }

  return { flags, positionals }
}

/** The second line of an unknown-flag message: the form that works, or the flags there are. */
function formThatWorks(
  command: string,
  args: ArgsDef,
  flag: ReadFlag,
  positionals: string[],
  after: ReadFlag | undefined,
): string {
  const name = flag.written.replace(/^-+/, '')
  const known = spellings(args)
  const env = args.env?.type === 'positional' ? (positionals[0] ?? '<env>') : undefined

  // The parser never gives a flag a value that starts with `-`.
  if (after?.declared && args[after.declared]?.type === 'string' && after.value === undefined) {
    return `A value that starts with - is written with =: ${after.written}=<value>`
  }
  if (command === 'destroy' && (name === 'only' || name === 'instance')) {
    const named = flag.value
      ?.split(',')
      .map((instance) => instance.trim())
      .filter(Boolean) ?? ['<instance>']
    const forms = named.map((instance) => `zbc destroy ${env} ${instance}`)
    return forms.length === 1
      ? `To destroy one instance, name it: ${forms[0]}`
      : [
          'Destroy one per command, an instance before anything it imports:',
          ...forms.map((form) => `  ${form}`),
        ].join('\n')
  }
  if (name === 'env' && env !== undefined) {
    return `The environment is the first argument: zbc ${command} ${flag.value ?? '<env>'}`
  }
  if (name === 'dry-run' && (command === 'apply' || command === 'destroy')) {
    return `There is no dry run. zbc list ${env} shows what an environment declares.`
  }
  if (name === 'version') return 'zbc --version prints the version.'
  if (command === 'secret exec') {
    return 'The command and its own flags go after --: zbc secret exec <env> -- <command>'
  }
  // A declared name behind the wrong dashes, or in a spelling citty ignores.
  const near = Object.keys(args).find(
    (declared) =>
      args[declared]!.type !== 'positional' && (declared === name || camelCase(declared) === name),
  )
  if (near) return `Write --${near}.`
  const declared = [...new Set(known.values())].map((each) => `--${each}`)
  return declared.length === 0
    ? `zbc ${command} takes no flags.`
    : `Its flags: ${declared.join(', ')}.`
}

/** The first thing wrong with a command's own words, or undefined. */
function commandFault(command: string, args: ArgsDef, argv: string[]): string | undefined {
  const nothing = NOTHING_DONE[command] ?? 'Nothing was done.'
  const { flags, positionals } = readArguments(argv, args)

  const at = flags.findIndex((flag) => flag.declared === undefined)
  if (at !== -1) {
    const flag = flags[at]!
    const before = flags[at - 1]
    const follows = before && argv[argv.findIndex((word) => word.startsWith(before.written)) + 1]
    return [
      `zbc ${command} has no ${flag.written} flag. ${nothing}`,
      formThatWorks(
        command,
        args,
        flag,
        positionals,
        follows?.startsWith(flag.written) ? before : undefined,
      ),
    ].join('\n')
  }

  const empty = (what: string) =>
    `zbc ${command} was given an empty ${what}, probably from an unset variable. ${nothing}`
  for (const flag of flags) {
    if (!NAME_FLAGS.has(flag.declared!)) continue
    // A blank entry beside a named one is let through: a list built in a shell
    // loop ends in a comma.
    if ((flag.value ?? '').split(',').every((entry) => entry.trim() === '')) {
      return empty(`name in --${flag.declared}`)
    }
  }
  const slots = Object.keys(args).filter((name) => args[name]!.type === 'positional')
  const blank = positionals.findIndex((word) => word.trim() === '')
  if (blank !== -1) return empty(POSITIONAL_NAMES[slots[blank] ?? ''] ?? 'argument')

  return undefined
}

/**
 * The message to stop on, or undefined to let citty run `argv`. A request for
 * help or the version runs nothing, so it is left alone.
 */
export function argumentFault(main: CommandDef<any>, argv: string[]): string | undefined {
  if (argv.includes('--help') || argv.includes('-h')) return undefined
  if (argv.length === 1 && argv[0] === '--version') return undefined

  let command = main
  let rest = argv
  const words: string[] = []
  // citty reads nothing that stands before a command's name, and says nothing.
  const ignored: string[] = []
  while (command.subCommands) {
    const subCommands = command.subCommands as Record<string, CommandDef<any>>
    const at = rest.findIndex((word) => !word.startsWith('-'))
    ignored.push(...(at === -1 ? rest : rest.slice(0, at)).filter((word) => word !== '--'))
    const name = rest[at]
    if (at === -1 || name === undefined || !Object.hasOwn(subCommands, name)) break
    command = subCommands[name]!
    words.push(name)
    rest = rest.slice(at + 1)
  }

  const path = words.join(' ')
  if (ignored.length > 0) {
    const flag = ignored[0]!.split('=')[0]
    return [
      `${['zbc', ...words].join(' ')} has no ${flag} flag before the command. ` +
        (NOTHING_DONE[path] ?? 'Nothing was done.'),
      'Flags go after the command.',
    ].join('\n')
  }
  // No such command, or none named: citty says so.
  if (command.subCommands) return undefined

  return commandFault(path, (command.args ?? {}) as ArgsDef, rest)
}
