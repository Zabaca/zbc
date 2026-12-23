#!/usr/bin/env bun
import { runMain } from 'citty'
import { main } from './main'
import { argumentFault } from './utils/argument-faults'
import { splitPassthrough } from './utils/passthrough'

const argv = splitPassthrough(process.argv.slice(2))

// Before citty, which takes a flag nobody declares without a word.
const fault = argumentFault(main, argv)
if (fault) {
  console.error(fault)
  process.exit(1)
}

runMain(main, { rawArgs: argv })
