// What a project's own file may ask git while `zbc plan` holds it (ADR-0029).
// A read is let through only where plan's answer is surely an apply's: what
// cannot be told to be so is refused. The reads are few, each matched by the
// shape of its whole argument list, and run with what would have git start a
// program, write or fetch switched off.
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

/** What the refusal of anything else says is let through. */
export const ALLOWED_READS =
  'git rev-parse, git describe (without --dirty) and git status --porcelain'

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
      /^(--tags|--all|--always|--long|--exact-match|--first-parent|--abbrev=\d+|--candidates=\d+|--(match|exclude)=.*)$/,
    takesValue: ['--match', '--exclude'],
  },
  status: {
    options:
      /^(--porcelain(=v[12])?|-z|-b|--branch|-u(no|normal|all)?|--untracked-files(=(no|normal|all))?)$/,
    paths: true,
  },
}

/**
 * Whether `args` is one of the reads, and whether it compares the working tree,
 * which can start a filter. No option goes before the verb.
 */
export function gitRead(args: string[]): { worktree: boolean } | undefined {
  const [verb = '', ...words] = args
  if (!Object.hasOwn(SHAPES, verb)) return undefined
  const shape = SHAPES[verb]!
  let porcelain = false
  for (let at = 0; at < words.length; at++) {
    const word = words[at]!
    if (word === '--' && shape.paths) break
    if (shape.takesValue?.includes(word)) {
      const value = words[++at]
      if (value === undefined || value.startsWith('-')) return undefined
    } else if (word.startsWith('-')) {
      if (!shape.options.test(word)) return undefined
      porcelain ||= word.startsWith('--porcelain')
    } else if (verb === 'status' || !REVISION.test(word)) {
      return undefined
    }
  }
  if (verb === 'status' && !porcelain) return undefined
  return { worktree: verb === 'status' }
}

/** Ahead of the verb: no pager, no watching program, no hooks. */
export const QUIET_GIT = [
  '--no-pager',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
]

type Env = Record<string, string | undefined>

/** `GIT_` variables that change what none of the reads answers. */
const ANSWERS_NO_DIFFERENTLY = new Set([
  'GIT_TERMINAL_PROMPT',
  'GIT_OPTIONAL_LOCKS',
  'GIT_PAGER',
  'GIT_EDITOR',
  'GIT_SEQUENCE_EDITOR',
  'GIT_ASKPASS',
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_AUTHOR_DATE',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  'GIT_COMMITTER_DATE',
])

/** How to reach a remote, which no read does: proxies and certificates are often set. */
const ABOUT_THE_NETWORK = /^GIT_((SSL|SSH|HTTP|PROXY)(_|$)|CURL_VERBOSE$)/

/** These only say which settings and folders to read: fine as the CLI itself was given them. */
const AS_THE_CLI_HAS_IT = new Set([
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_CEILING_DIRECTORIES',
])

/**
 * The first `GIT_` variable the file would run git with that may change its
 * answer under a plan. `own` is the CLI's environment before any project code.
 */
export function unsureGitVariable(asked: Env, own: Env): string | undefined {
  return Object.keys(asked).find(
    (name) =>
      name.startsWith('GIT_') &&
      asked[name] !== undefined &&
      !ANSWERS_NO_DIFFERENTLY.has(name) &&
      !ABOUT_THE_NETWORK.test(name) &&
      !(AS_THE_CLI_HAS_IT.has(name) && asked[name] === own[name]),
  )
}

/**
 * `PATH` without the folders a project can put a `git` of its own in: relative
 * ones, any `node_modules`, and the project.
 */
export function gitSearchPath(search: string, project: string): string {
  return search
    .split(path.delimiter)
    .filter((folder) => {
      if (!path.isAbsolute(folder) || folder.split(path.sep).includes('node_modules')) return false
      const inside = path.relative(project, folder)
      return (
        project === path.parse(project).root || inside.startsWith('..') || path.isAbsolute(inside)
      )
    })
    .join(path.delimiter)
}

/**
 * The environment a read runs in: the file's own, on a `PATH` without the
 * project's folders, with no index refresh on disk and nothing fetched over any
 * protocol.
 */
export function quietGitEnv(asked: Env, search: string): Env {
  return {
    ...asked,
    PATH: search,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: 'none',
    GIT_TERMINAL_PROMPT: '0',
  }
}
