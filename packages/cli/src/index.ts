#!/usr/bin/env bun
import { installReadOnly } from './engine/read-only'

// `zbc plan` writes nothing (ADR-0029), and the wrappers that hold that must be
// on before anything imports `node:fs` or `node:child_process`: Bun copies a
// builtin's named exports when it is first imported. So everything else here is
// imported afterwards, and this file imports nothing more up front.
if (process.argv.slice(2).find((word) => !word.startsWith('-')) === 'plan') installReadOnly()

const { runMain } = await import('citty')
const { main } = await import('./main')
const { appArgs } = await import('./commands/deploy')
const { argumentFault, NOTHING_DONE, readArguments } = await import('./utils/argument-faults')
const { splitPassthrough } = await import('./utils/passthrough')
const { oldBunWarning } = await import('./utils/bun-version')

const argv = splitPassthrough(process.argv.slice(2))

// Before citty, which takes a flag nobody declares without a word.
const fault = argumentFault(main, argv)
// `deploy`, `live` and `back` end on a sentence on stdout, which a workflow quotes.
const APP_VERBS = ['deploy', 'live', 'back']
const verb = argv.find((word) => !word.startsWith('-'))
if (fault) {
  console.error(fault)
  if (APP_VERBS.includes(verb!)) console.log(`zbc ${fault.split('\n')[0]!.slice(4)}`)
  process.exit(1)
}

// citty would answer a missing name with the usage, on stdout.
if (
  verb !== undefined &&
  APP_VERBS.includes(verb) &&
  !argv.some((word) => word === '--help' || word === '-h') &&
  readArguments(argv.slice(argv.indexOf(verb) + 1), appArgs).positionals.length < 2
) {
  console.log(`zbc ${verb} takes an environment and an app: ${NOTHING_DONE[verb]}`)
  process.exit(1)
}

const oldBun = oldBunWarning(process.argv.slice(2), Bun.version)
if (oldBun) console.error(oldBun)

runMain(main, { rawArgs: argv })
