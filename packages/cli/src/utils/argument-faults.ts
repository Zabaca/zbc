import type { ArgsDef, CommandDef } from 'citty'
import { offeredName } from './extra-arguments'

/**
 * A flag no command declares, and a value or name that is empty: both refused
 * before citty runs.
 *
 * citty 0.1.6 takes any flag. One nobody declares is put aside, with the word
 * after it, so `zbc destroy <env> --only a` tore down the whole environment. An
 * empty positional reads as an absent one to every command, so
 * `zbc destroy <env> "$NAME"` with NAME unset did the same. And `--flag=` with
 * nothing after it takes the next word, so `zbc apply <env> --json= a` applied
 * everything and wrote the result to a file named `a`. Every flag that takes a
 * value therefore refuses a blank one.
 *
 * The line is read the way citty's parser reads it, so that nothing it
 * understands is refused: which flag takes the next word, which hands it back
 * as a positional, and which spellings reach a declared flag at all.
 */

/** A flag as it was typed, matched against what the command declares. */
export interface ReadFlag {
  /** As typed, without any `=value`. */
  written: string
  /** The declared name it reaches, or undefined when it reaches none. */
  declared?: string
  /** What it was given. Undefined when nothing was. */
  value?: string
  /** The word `--flag=` took as its value, having nothing after its `=`. */
  swallowed?: string
}

export interface ReadArguments {
  flags: ReadFlag[]
  positionals: string[]
}

/**
 * The flags whose value is a name, and what it names: only the wording of a
 * blank one depends on this, never whether it is refused.
 */
const NAMING_FLAGS: Record<string, string> = {
  env: 'env',
  only: 'instance',
  'overwrite-module': 'module',
}

/** What did not happen, by the command that was asked. */
export const NOTHING_DONE: Record<string, string> = {
  apply: 'Nothing was applied.',
  plan: 'Nothing was planned.',
  destroy: 'Nothing was destroyed.',
  run: 'Nothing was run.',
  deploy: 'Nothing was deployed.',
  live: 'Nothing was read.',
  back: 'Nothing was switched.',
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
    for (const alias of aliasesOf(def)) found.set(alias, name)
    if (def.default === undefined) found.set(camelCase(name), name)
  }
  return found
}

const aliasesOf = (def: ArgsDef[string]): string[] =>
  [(def as { alias?: string | string[] }).alias ?? []].flat()

/** Split a command's words into flags and positionals, as citty's parser does. */
export function readArguments(argv: string[], args: ArgsDef): ReadArguments {
  const known = spellings(args)
  // By name or alias, as the parser has it: never by the camelCase spelling.
  const booleans = new Set(
    Object.entries(args)
      .filter(([, def]) => def.type === 'boolean')
      .flatMap(([name, def]) => [name, ...aliasesOf(def)]),
  )
  const isBoolean = (spelled: string): boolean => booleans.has(spelled)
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
      const written = word.split('=')[0]!
      flags.push({ written, declared: name && args[name]?.type === 'boolean' ? name : undefined })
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
    // A boolean's word went back to the positionals above.
    const swallowed = equals !== -1 && taken && !isBoolean(spelled) ? argv[i]! : undefined

    flags.push({ written: word.slice(0, dashes + spelled.length), declared, value, swallowed })
  }

  return { flags, positionals }
}

const isBlank = (value: string | undefined): boolean =>
  (value ?? '').split(',').every((entry) => entry.trim() === '')

/** A word as a shell takes it back; a placeholder is left to be read as one. */
const quoted = (word: string): string =>
  word.split(',').every((part) => /^(<[a-z]+>|[\w@%+=:./-]+)$/.test(part))
    ? word
    : `'${word.replaceAll("'", `'\\''`)}'`

/** What a blank value of this flag is called, or undefined when it names nothing. */
const namedBy = (command: string, flag: string): string | undefined =>
  command === 'secret exec' && flag === 'only' ? 'key' : NAMING_FLAGS[flag]

/**
 * Whether the word a blank `--flag=` took stays the flag's: a list of names
 * does, and so does `--env` where no positional could have been meant.
 */
const keepsWord = (args: ArgsDef, flag: string): boolean =>
  flag === 'only' ||
  flag === 'overwrite-module' ||
  (flag === 'env' && Object.values(args).every((def) => def.type !== 'positional'))

/** A flag the command has, written back with what it was given. */
function writtenFlag(command: string, args: ArgsDef, flag: ReadFlag): string {
  const name = flag.declared!
  if (args[name]!.type !== 'string') {
    // `--yes=false` without its value would be `--yes`.
    return flag.value === 'true' || flag.value === 'false'
      ? `${flag.written}=${flag.value}`
      : flag.written
  }
  const named = namedBy(command, name)
  const took = keepsWord(args, name) ? flag.swallowed : undefined
  const value = !isBlank(flag.value)
    ? quoted(flag.value!)
    : took === undefined
      ? `<${named ?? 'value'}>`
      : quoted(offeredName(took, named))
  return value.startsWith('-') ? `--${name}=${value}` : `--${name} ${value}`
}

/**
 * The positionals, with each word a blank flag took that was not its own to
 * name: the word of `--json= a` was meant as a positional, and so was a blank
 * one, which stands for a name that came out empty.
 */
function wordsOf(args: ArgsDef, { flags, positionals }: ReadArguments): string[] {
  const taken = flags.filter(
    (flag) =>
      flag.declared !== undefined &&
      args[flag.declared]!.type === 'string' &&
      !keepsWord(args, flag.declared) &&
      flag.swallowed !== undefined,
  )
  return [...positionals, ...taken.map((flag) => flag.swallowed!)]
}

/**
 * The command as it was meant, every word of the line kept: `<…>` where a name
 * is blank or a required one is missing, then the flags it has.
 */
function asMeant(command: string, args: ArgsDef, flags: ReadFlag[], words: string[]): string {
  const slots = Object.entries(args).filter(([, def]) => def.type === 'positional')
  const required = slots.filter(([, def]) => def.required !== false).length
  const filled: string[] = []
  for (let i = 0; i < Math.max(required, words.length); i++) {
    const given = words[i]
    // Past the last slot it is the last one again: `secret request` takes several.
    const slot = (slots[i] ?? slots.at(-1))?.[0] ?? 'argument'
    filled.push(quoted(offeredName(given, slot === 'keys' ? 'key' : slot)))
  }
  return [
    'zbc',
    command,
    ...filled,
    ...flags.filter((flag) => flag.declared).map((flag) => writtenFlag(command, args, flag)),
    // What follows `--` in `secret exec` is the child command, kept out of the line.
    ...(command === 'secret exec' ? ['-- <command>'] : []),
  ].join(' ')
}

/** Flags no command has, that say which environment or instance was meant. */
const MEANT_AS_NAMES = new Set(['env', 'only', 'instance'])

const bareName = (flag: ReadFlag): string => flag.written.replace(/^-+/, '')

/** What a flag was given, or took. */
const saidBy = (flag: ReadFlag): string | undefined =>
  flag.value?.trim() || flag.swallowed?.trim() || undefined

/** The instances a flag was given, a placeholder where it was given none. */
function namesIn(flag: ReadFlag): string[] {
  const names = (saidBy(flag) ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)
  return names.length > 0 ? names.map((name) => offeredName(name)) : ['<instance>']
}

/**
 * The line that said the environment or an instance with a flag the command
 * lacks, rewritten with each name where it belongs. Never narrower in words
 * than the line: a suggestion gets copied, and one that lost an instance name
 * would act on the whole environment.
 */
function renamed(command: string, args: ArgsDef, read: ReadArguments, asked: ReadFlag): string {
  const envFlag = read.flags.find((flag) => !flag.declared && bareName(flag) === 'env')
  const words = wordsOf(args, read)
  const env = offeredName(envFlag ? saidBy(envFlag) : words[0]?.trim(), 'env')
  const rest = envFlag ? words : words.slice(1)
  const kept = read.flags.filter((flag) => flag.declared)
  const lead = 'The environment is the first argument:'

  if (command !== 'apply' && command !== 'destroy' && command !== 'plan') {
    return `${lead} ${asMeant(command, args, kept, [env, ...rest])}`
  }

  const names = [
    ...rest.map((word) => offeredName(word.trim())),
    ...read.flags.filter((flag) => flag !== envFlag && flag.declared === 'only').flatMap(namesIn),
    ...read.flags.filter((flag) => flag !== envFlag && !flag.declared).flatMap(namesIn),
  ]
  if (command !== 'destroy') {
    const others = kept.filter((flag) => flag.declared !== 'only')
    const list = names.length > 1 ? ` --only ${quoted(names.join(','))}` : ''
    const head = asMeant(command, args, others, names.length === 1 ? [env, names[0]!] : [env])
    return `${asked === envFlag ? lead : 'Write it as:'} ${head}${list}`
  }
  if (names.length === 0) {
    return `${lead} zbc destroy ${quoted(env)}, which destroys everything in it.`
  }
  const forms = names.map((name) => `zbc destroy ${quoted(env)} ${quoted(name)}`)
  if (forms.length > 1) {
    return [
      'Destroy one per command, an instance before anything it imports:',
      ...forms.map((form) => `  ${form}`),
    ].join('\n')
  }
  return `${asked === envFlag ? lead : 'To destroy one instance, name it:'} ${forms[0]}`
}

/** The second line of an unknown-flag message: the form that works, or the flags there are. */
function formThatWorks(
  command: string,
  args: ArgsDef,
  flag: ReadFlag,
  read: ReadArguments,
  meantFor: ReadFlag | undefined,
): string {
  const name = bareName(flag)
  const known = spellings(args)

  // The parser never gives a flag a value that starts with `-`.
  if (
    meantFor?.declared &&
    args[meantFor.declared]?.type === 'string' &&
    meantFor.value === undefined
  ) {
    return `A value that starts with - is written with =: ${meantFor.written}=<value>`
  }
  const takesEnv = args.env?.type === 'positional'
  if (takesEnv && (name === 'env' || (command === 'destroy' && MEANT_AS_NAMES.has(name)))) {
    return renamed(command, args, read, flag)
  }
  if ((name === 'dry-run' || name === 'plan') && (command === 'apply' || command === 'destroy')) {
    const env = offeredName(read.positionals[0]?.trim(), 'env')
    return command === 'apply'
      ? `There is no --${name} flag: zbc plan ${env} shows what an apply would do.`
      : `There is no dry run of a destroy. zbc list ${env} shows what an environment declares.`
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

/**
 * The flags that may be given again, each adding to the last. Any other that
 * takes a value reaches its command as a list it cannot read when given twice.
 */
const REPEATABLE = new Set(['secret exec --only', 'update --overwrite-module'])

/** A flag that takes one value, given more than once. */
function repeatedFault(command: string, args: ArgsDef, read: ReadArguments): string | undefined {
  const names = read.flags
    .map((flag) => flag.declared!)
    .filter((name) => args[name]!.type === 'string' && !REPEATABLE.has(`${command} --${name}`))
  const twice = names.filter((name, i) => names.indexOf(name) !== i)
  if (twice.length === 0) return undefined

  // Only `--only` of `apply` and `plan` has a form to offer, its lists as one.
  // Which of two other values was meant cannot be told, so beside such a pair
  // nothing is offered.
  const listed = command === 'apply' || command === 'plan'
  const other = twice.find((name) => !(listed && name === 'only'))
  const said = `zbc ${command} takes --${other ?? 'only'} once. ${NOTHING_DONE[command] ?? 'Nothing was done.'}`
  if (other) return said

  const [env, ...words] = wordsOf(args, read)
  const list = new Set([
    ...read.flags.filter((flag) => flag.declared === 'only').flatMap(namesIn),
    ...words.map((word) => offeredName(word.trim())),
  ])
  const others = read.flags.filter((flag) => flag.declared !== 'only')
  const head = asMeant(command, args, others, [offeredName(env?.trim(), 'env')])
  return `${said}\nWrite it as one list: ${head} --only ${quoted([...list].join(','))}`
}

/** The first thing wrong with a command's own words, or undefined. */
function commandFault(command: string, args: ArgsDef, argv: string[]): string | undefined {
  const nothing = NOTHING_DONE[command] ?? 'Nothing was done.'
  const read = readArguments(argv, args)
  const { flags, positionals } = read

  // A flag that is not a misplaced name is the one reported: a command is only
  // offered back when nothing else was asked of it. `destroy --only a --dry-run`
  // must not be answered with a destroy.
  const unknown = flags.filter((flag) => flag.declared === undefined)
  const reported =
    unknown.find((flag) => bareName(flag) === 'dry-run') ??
    unknown.find((flag) => !MEANT_AS_NAMES.has(bareName(flag))) ??
    unknown[0]
  if (reported) {
    const at = flags.indexOf(reported)
    const flag = reported
    const before = flags[at - 1]
    const follows = before && argv[argv.findIndex((word) => word.startsWith(before.written)) + 1]
    return [
      `zbc ${command} has no ${flag.written} flag. ${nothing}`,
      formThatWorks(
        command,
        args,
        flag,
        read,
        follows?.startsWith(flag.written) ? before : undefined,
      ),
    ].join('\n')
  }

  const repeated = repeatedFault(command, args, read)
  if (repeated) return repeated

  const form = asMeant(command, args, flags, wordsOf(args, read))
  const empty = (what: string) =>
    `zbc ${command} was given an empty ${what}, probably from an unset variable. ${nothing}\n` +
    `The form that works: ${form}`
  for (const flag of flags) {
    const name = flag.declared!
    // A blank entry beside a named one is let through: a list built in a shell
    // loop ends in a comma.
    if (args[name]?.type !== 'string' || !isBlank(flag.value)) continue
    return empty(`${namedBy(command, name) ? 'name in' : 'value for'} --${name}`)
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
