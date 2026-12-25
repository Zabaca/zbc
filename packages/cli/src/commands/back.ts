import { defineCommand } from 'citty'
import { backInstance } from '../engine/app'
import { appArgs, runAppCommand } from './deploy'

/** `zbc back <env> <app>` — the version that was live before, live again (ADR-0033). */
export const backCommand = defineCommand({
  meta: {
    name: 'back',
    description: 'Switch an app to the version that was live before, with no build',
  },
  args: {
    ...appArgs,
    from: { type: 'string', description: 'Go back only while this commit is what is live' },
  },
  async run({ args }) {
    await runAppCommand('back', args, (projectRoot, envDir) =>
      backInstance(projectRoot, envDir, { env: args.env, app: args.app }, { from: args.from }),
    )
  },
})
