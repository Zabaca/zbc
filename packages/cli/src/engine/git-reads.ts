// What a project's own file may ask git while `zbc plan` holds it (ADR-0029):
// a few reads, each by the shape of its whole argument list, run with everything
// switched off that would have git start a program, write or fetch.
//
// Pure: `read-only.ts` runs them, and it must import no builtin that it wraps.

import * as path from 'node:path'

/** One word of a command line that a shell reads as it is written. */
const WORD = /(?:'[^'\n]*'|"[^"\\$`\n]*"|[A-Za-z0-9_./=:,@^~+%{}-])+/.source
const PLAIN_GIT = new RegExp(`^[ \\t]*git(?:[ \\t]+${WORD})+[ \\t]*$`)

/**
 * The arguments of a line that is one `git` command and nothing else: no second
 * command, redirect, substitution, pattern or variable. Undefined otherwise.
 * They are then run with no shell at all.
 */
export function commandLineArgs(line: string): string[] | undefined {
  if (!PLAIN_GIT.test(line)) return undefined
  const words = line.match(new RegExp(WORD, 'g'))!.slice(1)
  // A shell puts a home folder where a word starts with `~`.
  if (words.some((word) => word.startsWith('~'))) return undefined
  return words.map((word) => word.replace(/'([^']*)'|"([^"]*)"/g, '$1$2'))
}

/** A commit by any of its names. Never an option, and never a `commit:path`. */
const REVISION = /^[A-Za-z0-9_@][A-Za-z0-9_./^~{}@-]*$/

interface Shape {
  /** The options it may have, each matched whole. */
  options: RegExp
  /** Options whose value is the next word. */
  takesValue?: string[]
  /** Whether paths may follow `--`. */
  paths?: boolean
}

const SHAPES: Record<string, Shape> = {
  'rev-parse': {
    options:
      /^(--short(=\d+)?|--abbrev-ref|--symbolic-full-name|--show-toplevel|--show-prefix|--git-dir|--git-common-dir|--is-inside-work-tree|--is-shallow-repository|--verify|--quiet|-q)$/,
  },
  describe: {
    options:
      /^(--tags|--all|--always|--long|--exact-match|--first-parent|--abbrev=\d+|--candidates=\d+|--(match|exclude)=.*|--dirty(=.*)?)$/,
    takesValue: ['--match', '--exclude'],
  },
  log: {
    options:
      /^(-1|-n1|--max-count=1|--oneline|--no-merges|--first-parent|--no-decorate|--abbrev=\d+|--date=[A-Za-z0-9:%_-]+|--(format|pretty)=.+)$/,
    takesValue: ['-n'],
    paths: true,
  },
  status: {
    options:
      /^(--porcelain(=v[12])?|-z|-b|--branch|-u(no|normal|all)?|--untracked-files(=(no|normal|all))?)$/,
    paths: true,
  },
}

/** `%G?` and its like check a signature, which starts the signing program. */
const ASKS_A_SIGNATURE = /%[-+ ]?G/

/** A format spelled out. Any other name is a setting's, and it may say anything. */
const SPELLED_OUT = /^(oneline|short|medium|full|fuller|reference|raw|t?format:.*|.*%.*)$/s

/** `git log` of the one newest commit, in a format the line itself gives. */
function isOneLog(options: string[]): boolean {
  const counts = options.filter((word) => /^(-1|-n1|-n 1|--max-count=1)$/.test(word))
  const formats = options.filter((word) => /^--(oneline$|format=|pretty=)/.test(word))
  return (
    counts.length > 0 &&
    formats.length > 0 &&
    formats.every((word) => {
      if (word === '--oneline') return true
      const value = word.slice(word.indexOf('=') + 1)
      return SPELLED_OUT.test(value) && !ASKS_A_SIGNATURE.test(value)
    })
  )
}

/** `config --get <key>`, from one file of settings or all of them. */
function isConfigGet(words: string[]): boolean {
  const rest = /^--(local|global|system)$/.test(words[0] ?? '') ? words.slice(1) : words
  const [get, key, ...more] = rest
  return get === '--get' && /^[A-Za-z0-9_][^\s]*\.[A-Za-z0-9-]+$/.test(key ?? '') && !more.length
}

export interface GitRead {
  /** It compares the working tree, which can start a filter. */
  worktree: boolean
  /**
   * Set for `describe --dirty`, which writes the index whatever it is told
   * (only `status` heeds `GIT_OPTIONAL_LOCKS`): what to ask instead, and what
   * to add to its answer when `status` finds a change.
   */
  dirty?: { args: string[]; mark: string }
}

/** Whether `args` is one of the reads. No option goes before the verb. */
export function gitRead(args: string[]): GitRead | undefined {
  const [verb = '', ...words] = args
  if (verb === 'config') return isConfigGet(words) ? { worktree: false } : undefined
  if (!Object.hasOwn(SHAPES, verb)) return undefined
  const shape = SHAPES[verb]!
  const options: string[] = []
  let revisions = 0
  for (let at = 0; at < words.length; at++) {
    const word = words[at]!
    if (word === '--' && shape.paths) break
    if (shape.takesValue?.includes(word)) {
      const value = words[++at]
      if (value === undefined || value.startsWith('-')) return undefined
      options.push(`${word} ${value}`)
    } else if (word.startsWith('-')) {
      if (!shape.options.test(word)) return undefined
      options.push(word)
    } else if (verb === 'status' || !REVISION.test(word)) {
      return undefined
    } else {
      revisions++
    }
  }
  if (verb === 'log' && !isOneLog(options)) return undefined
  if (verb === 'status' && !options.some((word) => word.startsWith('--porcelain'))) return undefined
  const dirty = verb === 'describe' && options.find((word) => /^--dirty(=|$)/.test(word))
  if (!dirty) return { worktree: verb === 'status' }
  // Git refuses the two together.
  if (revisions > 0) return undefined
  return {
    worktree: true,
    dirty: {
      args: args.filter((word) => !/^--dirty(=|$)/.test(word)),
      mark: dirty.includes('=') ? dirty.slice(dirty.indexOf('=') + 1) : '-dirty',
    },
  }
}

/**
 * Ahead of the verb: no pager, no watching program, no hooks, no signature
 * check. A `-c` outranks every file of settings.
 */
export const QUIET_GIT = [
  '--no-pager',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'log.showSignature=false',
]

/** The `GIT_` variables that only say which settings and folders to read. */
const KEPT = new Set([
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_CEILING_DIRECTORIES',
])

/**
 * `PATH` without the folders a project can put a `git` of its own in: relative
 * ones, any `node_modules`, and the folder the CLI was run in.
 */
export function gitSearchPath(search: string, cwd: string): string {
  return search
    .split(path.delimiter)
    .filter((folder) => {
      if (!path.isAbsolute(folder) || folder.split(path.sep).includes('node_modules')) return false
      const inside = path.relative(cwd, folder)
      return cwd === path.parse(cwd).root || inside.startsWith('..') || path.isAbsolute(inside)
    })
    .join(path.delimiter)
}

/**
 * The environment they run in: what the file asked for, but no `GIT_` variable
 * of its own (one can name a program, a trace file or another repository), only
 * `own`, the CLI's from before any project code ran, saying which settings to
 * read and where `git` is. The index is not refreshed on disk, and nothing is
 * fetched over any protocol.
 */
export function quietGitEnv(
  asked: Record<string, string | undefined>,
  own: Record<string, string | undefined>,
  cwd: string,
): Record<string, string | undefined> {
  return {
    ...Object.fromEntries(Object.entries(asked).filter(([name]) => !name.startsWith('GIT_'))),
    ...Object.fromEntries(Object.entries(own).filter(([name]) => KEPT.has(name))),
    PATH: gitSearchPath(own.PATH ?? '', cwd),
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: 'none',
    GIT_TERMINAL_PROMPT: '0',
  }
}
