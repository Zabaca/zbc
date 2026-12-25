import { defineCommand } from 'citty'
import pkg from '../package.json' with { type: 'json' }
import { addCommand } from './commands/add'
import { applyCommand } from './commands/apply'
import { backCommand } from './commands/back'
import { deployCommand } from './commands/deploy'
import { destroyCommand } from './commands/destroy'
import { initCommand } from './commands/init'
import { listCommand } from './commands/list'
import { liveCommand } from './commands/live'
import { planCommand } from './commands/plan'
import { runCommand } from './commands/run'
import { secretCommand } from './commands/secret'
import { updateCommand } from './commands/update'

/** The command tree. `index.ts` runs it; the argument check reads it. */
export const main = defineCommand({
  meta: {
    name: 'zbc',
    version: pkg.version,
    description: 'Zabaca stack CLI',
  },
  subCommands: {
    plan: planCommand,
    apply: applyCommand,
    deploy: deployCommand,
    live: liveCommand,
    back: backCommand,
    destroy: destroyCommand,
    init: initCommand,
    add: addCommand,
    list: listCommand,
    run: runCommand,
    secret: secretCommand,
    update: updateCommand,
  },
})
