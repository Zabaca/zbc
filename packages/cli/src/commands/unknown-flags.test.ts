import { afterEach, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { parseArgs, type ArgsDef, type CommandDef } from 'citty'
import { main } from '../main'
import { argumentFault, readArguments } from '../utils/argument-faults'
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
        'Nothing was destroyed.\n',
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
  ])('positionals of %p', (argv) => {
    const args: ArgsDef = {
      yes: { type: 'boolean' },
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
