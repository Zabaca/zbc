#!/usr/bin/env bun
import { installReadOnly } from './engine/read-only'

// `zbc plan` writes nothing (ADR-0029), and the wrappers that hold that must be
// on before anything imports `node:fs` or `node:child_process`: Bun copies a
// builtin's named exports when it is first imported. So everything else here is
// imported afterwards, and this file imports nothing more up front.
if (process.argv.slice(2).find((word) => !word.startsWith('-')) === 'plan') installReadOnly()

const { runMain } = await import('citty')
const { main } = await import('./main')
const { argumentFault } = await import('./utils/argument-faults')
const { splitPassthrough } = await import('./utils/passthrough')

const argv = splitPassthrough(process.argv.slice(2))

// Before citty, which takes a flag nobody declares without a word.
const fault = argumentFault(main, argv)
if (fault) {
  console.error(fault)
  process.exit(1)
}

runMain(main, { rawArgs: argv })
