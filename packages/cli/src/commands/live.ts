import { defineCommand } from 'citty'
import { liveInstance } from '../engine/app'
import { appArgs, runAppCommand } from './deploy'

/** `zbc live <env> <app>` — which commit is live, and the one before. Reads only. */
export const liveCommand = defineCommand({
  meta: {
    name: 'live',
    description: 'Say which commit of an app is live, since when, and which one was before it',
  },
  args: {
    ...appArgs,
    json: { type: 'boolean', description: 'Print it as one line of JSON', default: false },
  },
  async run({ args }) {
    await runAppCommand('live', args, async (projectRoot, envDir) => {
      const target = { env: args.env, app: args.app }
      const answer = await liveInstance(projectRoot, envDir, target)
      return args.json ? JSON.stringify({ ...target, ...answer }) : answer.summary
    })
  },
})
