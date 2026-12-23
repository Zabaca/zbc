import { afterEach, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { parseArgs, type ArgsDef, type CommandDef } from 'citty'
import { main } from '../main'
import { argumentFault, readArguments } from '../utils/argument-faults'
import { splitPassthrough } from '../utils/passthrough'
import { cleanupProjects, makeProject, runCli } from './fixtures'

/**
 * A flag nobody declares, and a name that is empty.
 *
 * The parser kept an unknown flag aside, with the word after it, and said
 * nothing: `zbc destroy production --only a` tore down the whole environment.
 * An empty positional read as an absent one, so `zbc destroy production "$NAME"`
 * with NAME unset did the same.
 */

const FIXTURES = path.join(import.meta.dir, '../engine/fixtures.ts')

/** An instance that leaves a file behind for whatever verb reached it. */
function traced(name: string): string {
  return `
    import { fakeModule } from '${FIXTURES}'
    import * as fs from 'node:fs'
    const mark = (ctx, verb) => fs.writeFileSync(ctx.projectRoot + '/' + verb + '-${name}', '')
    export default fakeModule('${name}-module', {
      apply: async (_c, ctx) => { mark(ctx, 'applied'); return {} },
      destroy: async (_c, ctx) => mark(ctx, 'destroyed'),
      actions: { poke: { description: 'poke it', run: async (_c, ctx) => mark(ctx, 'ran') } },
    }).instance({ name: '${name}', config: {} })
  `
}

const project = () => makeProject({ instances: { 'a.ts': traced('a'), 'b.ts': traced('b') } })

const traces = (root: string) =>
  fs
    .readdirSync(root)
    .filter((file) => /^(applied|destroyed|ran)-/.test(file))
    .toSorted()

/** Every command that runs something, by the words that name it. */
function commands(command: CommandDef<any> = main, words: string[] = []): [string[], ArgsDef][] {
  const subCommands = command.subCommands as Record<string, CommandDef<any>> | undefined
  if (!subCommands) return [[words, (command.args ?? {}) as ArgsDef]]
  return Object.entries(subCommands).flatMap(([name, sub]) => commands(sub, [...words, name]))
}

afterEach(() => {
  cleanupProjects()
})

describe('an unknown flag is refused before anything runs', () => {
  test('destroy --only gives the form that destroys one instance', async () => {
    const root = project()
    const result = await runCli(root, ['destroy', 'production', '--only', 'a'])

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toBe(
      'zbc destroy has no --only flag. Nothing was destroyed.\n' +
        'To destroy one instance, name it: zbc destroy production a\n',
    )
    expect(result.stdout).toBe('')
    expect(traces(root)).toEqual([])
  })

  test.each([
    [['destroy', 'production', '--only=a,b'], '  zbc destroy production b'],
    [['destroy', '--only', 'a', 'production'], 'zbc destroy production a'],
    [['destroy', 'production', '--instance', 'a'], 'zbc destroy production a'],
    [['destroy', 'production', '--dry-run'], 'There is no dry run'],
    [['destroy', 'production', '--yes'], 'zbc destroy takes no flags.'],
    [['destroy', 'production', '-', 'a'], 'has no - flag'],
    [['destroy', 'production', '--no-such'], 'has no --no-such flag'],
    [['apply', 'production', '--onyl', 'a'], 'Its flags: --only, --json.'],
    [['apply', 'production', '-only', 'a'], 'Write --only.'],
    [['apply', 'production', '--no-only'], 'has no --no-only flag'],
    [['apply', '--env', 'production'], 'zbc apply production'],
    [['apply', 'production', '--version'], 'zbc --version prints the version'],
    [['--dry-run', 'destroy', 'production'], 'Nothing was destroyed'],
    [['secret', '--nope', 'list'], 'has no --nope flag'],
    [['run', 'production', 'a', 'poke', '--force'], 'Nothing was run'],
    [['list', 'production', '--jsn'], 'Nothing was listed'],
    [['add', 'r2', '--force'], 'Nothing was added'],
    [['init', 'name', '--force'], 'Nothing was scaffolded'],
    [['update', '--force'], 'Nothing was updated'],
    [['update', '--overwriteEdits'], 'Write --overwrite-edits.'],
    [['secret', 'request', 'A', '--nope'], 'Nothing was requested'],
    [['secret', 'request', 'A', '--reason', '- needs it'], '--reason=<value>'],
    [['secret', 'get', 'production', 'A', '--allowBlank'], 'Write --allow-blank.'],
    [['secret', 'open', 'x.yaml', '--nope'], 'Nothing was printed'],
    [['secret', 'list', '--nope'], 'Nothing was listed'],
    [['secret', 'edit', '--nope'], 'Nothing was opened'],
    [['secret', 'broker', 'keys', '--nope'], 'Nothing was done'],
    [['secret', 'exec', 'production', '--nope', '--', 'true'], 'Nothing was run'],
    [['secret', 'exec', 'production', 'ls', '-l'], 'go after --'],
  ])('%p', async (argv, said) => {
    const root = project()
    const result = await runCli(root, argv)

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(said)
    expect(result.stdout).toBe('')
    expect(traces(root)).toEqual([])
  })

  test('the value given to an unknown flag is not echoed back', async () => {
    const root = project()
    const result = await runCli(root, ['apply', 'production', '--token=hunter2'])

    expect(result.exitCode).toBe(1)
    expect(result.stderr).not.toContain('hunter2')
  })
})

describe('an empty name is refused before anything runs', () => {
  test('destroy does not take it for the whole environment', async () => {
    const root = project()
    const result = await runCli(root, ['destroy', 'production', ''])

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toBe(
      'zbc destroy was given an empty instance name, probably from an unset variable. ' +
        'Nothing was destroyed.\n' +
        'The form that works: zbc destroy production <instance>\n',
    )
    expect(result.stdout).toBe('')
    expect(traces(root)).toEqual([])
  })

  test.each([
    [['destroy', 'production', '  '], 'empty instance name'],
    [['destroy', 'production', '--', ''], 'empty instance name'],
    [['destroy', ''], 'empty environment name'],
    [['apply', 'production', ''], 'empty instance name'],
    [['apply', ''], 'empty environment name'],
    [['apply', 'production', '--only', ''], 'empty name in --only'],
    [['apply', 'production', '--only', ' , '], 'empty name in --only'],
    [['apply', 'production', '--only'], 'empty name in --only'],
    [['apply', 'production', '--only='], 'empty name in --only'],
    [['run', 'production', 'a', ''], 'empty action name'],
    [['run', 'production', '', 'poke'], 'empty instance name'],
    [['run', 'production', 'a', '--yes', ''], 'empty action name'],
    [['list', ''], 'empty environment name'],
    [['add', ''], 'empty module name'],
    [['init', ''], 'empty project name'],
    [['update', ''], 'empty app name'],
    [['update', '--overwrite-module', ''], 'empty name in --overwrite-module'],
    [['secret', 'get', 'production', ''], 'empty key name'],
    [['secret', 'list', '--env', ''], 'empty name in --env'],
    [['secret', 'request', ''], 'empty key name'],
    [['secret', 'exec', '', '--', 'true'], 'empty environment name'],
    [['secret', 'exec', 'production', '--only', '', '--', 'true'], 'empty name in --only'],
    [['secret', 'edit', ''], 'empty environment name'],
  ])('%p', async (argv, said) => {
    const root = project()
    const result = await runCli(root, argv)

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(said)
    expect(result.stderr).toContain('unset variable')
    expect(result.stdout).toBe('')
    expect(traces(root)).toEqual([])
  })
})

// `--x=` with nothing after it takes the next word as its value, so the word
// that was meant as a name went into the flag and the rest of the line ran.
describe('a flag given an empty value is refused', () => {
  test.each([
    [
      ['apply', 'production', '--json=', 'a'],
      'zbc apply was given an empty value for --json, probably from an unset variable. Nothing was applied.\n' +
        'The form that works: zbc apply production a --json <value>\n',
    ],
    [
      ['init', '--dir=', 'hello'],
      'zbc init was given an empty value for --dir, probably from an unset variable. Nothing was scaffolded.\n' +
        'The form that works: zbc init hello --dir <value>\n',
    ],
    [
      ['update', '--ref=', 'space'],
      'zbc update was given an empty value for --ref, probably from an unset variable. Nothing was updated.\n' +
        'The form that works: zbc update space --ref <value>\n',
    ],
  ])('%p', async (argv, said) => {
    const root = project()
    const before = fs.readdirSync(root).toSorted()
    const result = await runCli(root, argv)

    expect(result.stderr).toBe(said)
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe('')
    expect(fs.readdirSync(root).toSorted()).toEqual(before)
  })

  // Read off the commands, so a flag added to one is covered without a list.
  test('every flag that takes a value refuses a blank one, in every spelling', () => {
    for (const [words, args] of commands()) {
      const filled = Object.entries(args)
        .filter(([, def]) => def.type === 'positional' && def.required !== false)
        .map(([name]) => name)
      for (const [name, def] of Object.entries(args)) {
        if (def.type !== 'string') continue
        for (const flag of [
          [`--${name}=`],
          [`--${name}`, ''],
          [`--${name}`, '  '],
          [`--${name}`],
        ]) {
          const argv = [...words, ...filled, ...flag]
          expect([argv, argumentFault(main, argv)]).toEqual([
            argv,
            expect.stringContaining(`--${name} <`),
          ])
        }
      }
    }
  })

  test.each([
    [['destroy', 'production', '--only', ''], 'name it: zbc destroy production <instance>'],
    [['destroy', 'production', '--only', ' , '], 'name it: zbc destroy production <instance>'],
    [['destroy', '', '--only', 'a'], 'name it: zbc destroy <env> a'],
    [['destroy', '--env', ''], 'zbc destroy <env>'],
    [['destroy', 'production', ''], 'The form that works: zbc destroy production <instance>'],
    [['destroy', ''], 'The form that works: zbc destroy <env>'],
    [['run', 'production', '', 'poke'], 'zbc run production <instance> poke'],
    [['apply', '--only', ''], 'zbc apply <env> --only <instance>'],
    [['secret', 'get', 'production', ''], 'zbc secret get production <key>'],
    [['secret', 'request', 'A', ''], 'zbc secret request A <key>'],
    [['secret', 'exec', '', '--', 'true'], 'zbc secret exec <env> -- <command>'],
    [['secret', 'exec', 'production', '--only', ''], 'zbc secret exec production --only <key>'],
  ])('%p shows a form that works', (argv, form) => {
    expect(argumentFault(main, splitPassthrough(argv))?.split('\n')[1]).toContain(form)
  })

  test.each([
    [['apply', 'production', '--no-token=hunter2']],
    [['apply', '--no-token=hunter2', 'production']],
    [['--no-token=hunter2', 'apply', 'production']],
  ])('%p does not repeat the value', (argv) => {
    const fault = argumentFault(main, argv)

    expect(fault).toContain('has no --no-token flag')
    expect(fault).not.toContain('hunter2')
  })

  test('apply itself refuses an --only that names nothing, whatever let it through', async () => {
    const root = project()
    const script = [
      `import { runCommand } from '${Bun.resolveSync('citty', import.meta.dir)}'`,
      `import { applyCommand } from '${path.join(import.meta.dir, 'apply.ts')}'`,
      `await runCommand(applyCommand, { rawArgs: ['production', '--only', ' , '] })`,
    ].join('\n')
    const child = Bun.spawn(['bun', '-e', script], { cwd: root, stdout: 'pipe', stderr: 'pipe' })
    const stderr = await new Response(child.stderr).text()

    expect(await child.exited).toBe(1)
    expect(stderr).toContain('--only was given but named no instances.')
    expect(traces(root)).toEqual([])
  })
})

/** What follows the environment in every `zbc apply|destroy` a message offers. */
const offered = (fault: string): string[] =>
  [...fault.matchAll(/zbc (?:apply|destroy) (?!has |was |takes )[^\s,]+([^\n]*)/g)].map(
    (match) => match[1]!,
  )

// A suggestion gets copied. One that drops a word of the line it answers can do
// more than that line asked for.
const once = (command: string, flag: string, nothing: string) =>
  `zbc ${command} takes ${flag} once. ${nothing}\n`

describe('a flag that takes one value, given twice, is refused', () => {
  const asOneList = (list: string) =>
    `${once('apply', '--only', 'Nothing was applied.')}Write it as one list: zbc apply ${list}\n`

  test.each([
    [
      ['apply', 'production', '--only', 'a', '--only', 'b', 'c', 'd'],
      asOneList('production --only a,b,c,d'),
    ],
    [['apply', 'production', '--only', 'a', '--only=b'], asOneList('production --only a,b')],
    [['apply', '--only', 'a', 'production', '--only', 'a'], asOneList('production --only a')],
    [['apply', '--only', 'a', '--only', 'b'], asOneList('<env> --only a,b')],
    [
      ['apply', 'production', '--only=', 'a', '--only', ''],
      asOneList('production --only a,<instance>'),
    ],
    [
      ['apply', 'production', '--only', 'a', '--json', 'out', '--only', 'b'],
      asOneList('production --json out --only a,b'),
    ],
    [
      ['apply', 'production', '--json', 'x', '--json', 'y'],
      once('apply', '--json', 'Nothing was applied.'),
    ],
    [
      ['apply', 'production', '--only', 'a', '--only', 'b', '--json=x', '--json=y'],
      once('apply', '--json', 'Nothing was applied.'),
    ],
    [['add', 'r2', '--env', 'a', '--env=b'], once('add', '--env', 'Nothing was added.')],
    [
      ['init', 'name', '--core-url', 'a', '--coreUrl', 'b'],
      once('init', '--core-url', 'Nothing was scaffolded.'),
    ],
  ])('%p', async (argv, said) => {
    const root = project()
    const before = fs.readdirSync(root).toSorted()
    const result = await runCli(root, argv)

    expect(result.stderr).toBe(said)
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe('')
    expect(fs.readdirSync(root).toSorted()).toEqual(before)
  })

  // Both add each to the last, so there is nothing to refuse.
  test.each([
    [['secret', 'exec', 'production', '--only', 'A', '--only', 'B']],
    [['update', '--overwrite-module', 'a', '--overwrite-module', 'b']],
  ])('%p is let through', (argv) => {
    expect(argumentFault(main, argv)).toBeUndefined()
  })
})

describe('no suggested command covers more than what was typed', () => {
  /** Every way a line can name the instance `a`, right or wrong. */
  const NAMING = [
    ['a'],
    ['--only', 'a'],
    ['--only=a'],
    ['--only=', 'a'],
    ['--instance', 'a'],
    ['--json=', 'a'],
    ['--force', 'a'],
  ]
  const ENV = [['production'], ['--env', 'production'], ['--env=', 'production'], ['']]
  const SPOILERS = [[], [''], ['--json='], ['--only', ''], ['--dry-run'], ['--yes']]

  const lines = ['apply', 'destroy'].flatMap((command) =>
    ENV.flatMap((env) =>
      NAMING.flatMap((naming) =>
        SPOILERS.flatMap((spoiler) => [
          [command, ...env, ...naming, ...spoiler],
          [command, ...env, ...spoiler, ...naming],
          // A bare word ahead of the environment would be the environment.
          ...(naming[0] === 'a' ? [] : [[command, ...naming, ...env, ...spoiler]]),
        ]),
      ),
    ),
  )

  test('it names the instance, or leaves a place for one', () => {
    const bare = lines
      .map((argv) => [argv, argumentFault(main, argv)] as const)
      .filter(([, fault]) =>
        offered(fault ?? '').some((rest) => !/(^|[ ,])(a|<instance>)(?=$|[ ,.])/.test(rest)),
      )

    expect(bare).toEqual([])
    // The lines above do reach suggestions, so an empty list means something.
    expect(lines.filter((argv) => offered(argumentFault(main, argv) ?? '').length)).not.toEqual([])
  })

  test.each([
    [['apply', 'production', '--json=', 'a'], 'zbc apply production a --json <value>'],
    [
      ['apply', 'production', '--only', 'a', '--json='],
      'zbc apply production --only a --json <value>',
    ],
    [['apply', '', '--only', 'a'], 'zbc apply <env> --only a'],
    [['apply', 'production', '--only=', 'a'], 'zbc apply production --only a'],
    [['apply', '--env', 'production', 'a'], 'zbc apply production a'],
    [['apply', '--env', 'production', '--only', 'a,b'], 'zbc apply production --only a,b'],
    [['apply', '--env', 'production', '--only', ''], 'zbc apply production <instance>'],
    [['destroy', '--env', 'production', 'a'], 'zbc destroy production a'],
    [['destroy', 'production', 'b', '--only', 'a'], 'zbc destroy production a'],
    [['destroy', 'production', '--only=', 'a'], 'zbc destroy production a'],
    [['run', 'production', 'a', '', '--yes=false'], 'zbc run production a <action> --yes=false'],
    [
      ['secret', 'request', 'A', '--reason', 'two words', ''],
      "request A <key> --reason 'two words'",
    ],
    [
      ['secret', 'exec', '--env', 'production', '--only', 'A'],
      'exec production --only A -- <command>',
    ],
  ])('%p offers %s', (argv, form) => {
    expect(argumentFault(main, argv)).toContain(form)
  })

  test.each([[['destroy', '--env', 'production']], [['destroy', '--env=', 'production']]])(
    '%p says that what it offers destroys everything',
    (argv) => {
      expect(argumentFault(main, argv)?.split('\n')[1]).toBe(
        'The environment is the first argument: zbc destroy production, which destroys everything in it.',
      )
    },
  )

  test.each([
    [['destroy', 'production', '--only', 'a', '--dry-run']],
    [['destroy', '--env', 'production', '--dry-run']],
  ])('%p, a request for a dry run, offers no destroy', (argv) => {
    const fault = argumentFault(main, argv)

    expect(fault).toContain('There is no dry run')
    expect(offered(fault!)).toEqual([])
  })
})

/** A small seeded generator, so a failing line is the same line next time. */
function seeded(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** The words of an offered line, placeholders filled in and quotes taken off. */
const wordsIn = (line: string): string[] =>
  (line.replace(/(, which destroys everything in it)?\.$/, '').match(/'[^']*'|\S+/g) ?? []).map(
    (word) =>
      word
        .replace('<instance>', 'zz')
        .replace('<env>', 'production')
        .replace('<value>', 'out.json')
        .replace(/^'(.*)'$/, '$1'),
  )

/** Whether the line could mean fewer than all: a second name, or a flag that narrows. */
function narrows(argv: string[]): boolean {
  const end = argv.indexOf('--')
  const flags = end === -1 ? argv : argv.slice(0, end)
  if (flags.some((word) => word === '--instance' || word.startsWith('--only'))) return true
  const names = [
    // A word after `--json` is its path, not a name.
    ...flags.filter((word, i) => !word.startsWith('-') && flags[i - 1] !== '--json'),
    ...(end === -1 ? [] : argv.slice(end + 1)),
  ]
  return names.length > 1
}

// Blanks, a second `--`, words that begin with a dash: the offered line is read
// back as the command would read it, and what it would act on is compared with
// what was typed.
describe('what an offered line would select', () => {
  const WORDS = [
    'production',
    'a',
    'b',
    '',
    '  ',
    '--',
    '-x',
    '--only',
    '--only=',
    '--instance',
    '--env',
    '--env=',
    '--json',
    '--json=',
    '--dry-run',
    '--yes',
  ]

  /** What the command would act on: instances, 'all', or nothing when it refuses the line. */
  function selects(command: string, words: string[]): string[] | 'all' | 'nothing' {
    if (argumentFault(main, [command, ...words])) return 'nothing'
    const args = commands().find(([names]) => names[0] === command)![1]
    const parsed = parseArgs<any>(words, args)
    if (parsed._.length > 2) return 'nothing'
    const instance = parsed._[1] as string | undefined
    const only = String(parsed.only ?? '')
      .split(',')
      .filter((name) => name.trim())
    if (instance !== undefined) return only.length > 0 ? 'nothing' : [instance]
    if (only.length > 0) return only
    return parsed.only === undefined ? 'all' : 'nothing'
  }

  test('never everything, where the line named something', () => {
    const random = seeded(334)
    const pick = () => WORDS[Math.floor(random() * WORDS.length)]!
    const wider: string[] = []
    let offers = 0
    for (let i = 0; i < 20_000; i++) {
      const command = random() < 0.5 ? 'apply' : 'destroy'
      const argv = Array.from({ length: 1 + Math.floor(random() * 6) }, pick)
      const fault = argumentFault(main, [command, ...argv])
      for (const [, verb, rest] of (fault ?? '').matchAll(
        /zbc (apply|destroy) (?!has |was |takes )(.*)/g,
      )) {
        offers++
        const words = wordsIn(rest!)
        const found = selects(verb!, words)
        if (found === 'all' && narrows(argv)) {
          wider.push(`${command} ${JSON.stringify(argv)} offers ${verb} ${rest}`)
        }
      }
    }

    expect(wider.slice(0, 10)).toEqual([])
    expect(offers).toBeGreaterThan(1000)
  })

  test.each([
    [['apply', 'production', '--json=', ''], 'zbc apply production <instance> --json <value>'],
    [['destroy', 'production', '--only', 'a', '--', '--'], 'zbc destroy production <instance>'],
    [['destroy', 'production', '--only=--'], 'zbc destroy production <instance>'],
    [['destroy', 'production', '--only', ' --'], 'zbc destroy production <instance>'],
    [['add', '--env=', 'r2'], 'zbc add r2 --env <env>'],
    [['secret', 'list', '--env=', 'preview'], 'zbc secret list --env preview'],
  ])('%p offers %s', (argv, form) => {
    const fault = argumentFault(main, argv)

    expect(fault).toContain(form)
    expect(fault).not.toMatch(/zbc destroy production --(\s|$)/m)
  })

  // The commands' own refusal of a word too many writes lines too.
  test.each([
    [['destroy', 'production', '--', '--only', 'a', '--']],
    [['apply', 'production', '--', '--only', 'a', '--']],
    [['destroy', 'production', ' --', 'b']],
    [['apply', 'production', ' --', 'b']],
  ])('%p offers no word that starts with a dash as a name', async (argv) => {
    const root = project()
    const { stderr, exitCode } = await runCli(root, argv)

    expect(exitCode).toBe(1)
    expect(stderr).toContain('<instance>')
    expect(stderr).not.toMatch(/zbc destroy production -|--only (\S*,)?-/)
    expect(traces(root)).toEqual([])
  })
})

describe('what was legitimate still is', () => {
  test.each([
    [
      ['apply', 'production', '--json=out.json'],
      ['applied-a', 'applied-b'],
    ],
    [['apply', '--only=a', 'production'], ['applied-a']],
    [
      ['apply', 'production', '--only', 'a,b,'],
      ['applied-a', 'applied-b'],
    ],
    [['run', 'production', 'a', 'poke', '--yes=false'], ['ran-a']],
    [['run', '--no-yes', 'production', 'a', 'poke'], ['ran-a']],
    [['destroy', '--', 'production', 'a'], ['destroyed-a']],
  ])('%p', async (argv, left) => {
    const root = project()
    const result = await runCli(root, argv)

    expect(result.stderr).not.toContain('Nothing was')
    expect(result.exitCode).toBe(0)
    expect(traces(root)).toEqual(left)
  })

  test.each([[['destroy', '--nope', '--help']], [['apply', '-h']], [['--version']]])(
    '%p shows its page and runs nothing',
    async (argv) => {
      const root = project()
      // Under `bun test` citty's printer is silent unless the child is told
      // it is not in a test.
      const result = await runCli(root, argv, { NODE_ENV: 'production', TEST: '' })

      expect(result.exitCode).toBe(0)
      expect(result.stdout + result.stderr).toContain('0.')
      expect(result.stdout + result.stderr).not.toContain('Nothing was')
      expect(traces(root)).toEqual([])
    },
  )

  test('a child command keeps its own flags and empty words', async () => {
    const root = makeProject({ secrets: 'A: one\n' })
    const argv = ['secret', 'exec', 'production', '--only', 'A', '--']
    const result = await runCli(root, [...argv, 'echo', '--help', '-x', ''])

    expect(result.stderr).toBe('')
    expect(result.stdout).toBe('--help -x \n')
  })

  test('every declared flag passes, in every spelling the parser reads', () => {
    for (const [words, args] of commands()) {
      const positionals = Object.values(args).filter((def) => def.type === 'positional')
      const filled = positionals.map((_def, i) => `p${i}`)
      for (const [name, def] of Object.entries(args)) {
        if (def.type === 'positional') continue
        const camel = name.replace(/-(\w)/g, (_m, c: string) => c.toUpperCase())
        const names = def.default === undefined ? [name, camel] : [name]
        const spellings = names.flatMap((spelled) =>
          def.type === 'boolean'
            ? [[`--${spelled}`], [`--no-${spelled}`], [`--${spelled}=false`]]
            : [[`--${spelled}`, 'v'], [`--${spelled}=v`]],
        )
        for (const flag of spellings) {
          for (const argv of [
            [...words, ...flag, ...filled],
            [...words, ...filled, ...flag],
          ]) {
            // A boolean ahead of the positionals takes the first word and hands
            // it back, which is the parser's way and still passes.
            expect([argv, argumentFault(main, argv)]).toEqual([argv, undefined])
          }
        }
      }
    }
  })

  test('no flag is declared as --no-…, which the parser could never set', () => {
    for (const [words, args] of commands()) {
      for (const name of Object.keys(args)) {
        expect([words, name.startsWith('no-')]).toEqual([words, false])
      }
    }
  })

  /** The check reads the line as the parser does, or it refuses the wrong word. */
  test.each([
    [['a', '--yes', 'b']],
    [['--yes', 'true', 'a']],
    [['--yes=nope', 'a']],
    [['--name', 'x', 'a']],
    [['--name=', 'x', 'a']],
    [['--name', '--yes', 'a']],
    [['--other', 'x', 'a']],
    [['--no-yes', 'a']],
    [['a', '--', '--yes', 'b']],
    [['-ab', 'x', 'a']],
    [['a', '-', 'b']],
    [['--yes', '', 'a']],
    [['--dryRun', 'x', 'a']],
    [['-y', 'a']],
    [['--y', 'a', 'b']],
  ])('positionals of %p', (argv) => {
    const args: ArgsDef = {
      yes: { type: 'boolean', alias: 'y' },
      name: { type: 'string' },
      'dry-run': { type: 'boolean' },
    }
    // citty turns a word it pushed back after a boolean flag into 0 when empty.
    const parsed: unknown[] = (parseArgs(argv, args)._ as unknown[]).map((word) =>
      word === 0 ? '' : word,
    )

    expect<unknown[]>(readArguments(argv, args).positionals).toEqual(parsed)
  })
})
