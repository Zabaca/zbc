// New code for one app, what is live, and going back (ADR-0033): `zbc deploy`,
// `zbc live`, `zbc back`.
//
// The whole point is what this does NOT do. It opens no secrets file, asks no
// Key Broker, applies no import and runs no instance's `apply`: the one
// instance's module is handed its config and a context that refuses both.

import { createApplyContext } from '../../templates/infra/src/context'
import type {
  AppBackOptions,
  AppDeployOptions,
  AppLive,
  AppTarget,
  ApplyContext,
  BoundApp,
  OutputRef,
} from '../../templates/infra/src/types'
import { findInstance } from './actions'
import { parseInstanceConfig } from './config'
import { discoverInstances } from './discover'

/** A context whose `secret` and `output` say what to do instead, by throwing. */
function closedContext(projectRoot: string, { env, app }: AppTarget): ApplyContext {
  const context = createApplyContext({ secrets: {}, imports: {}, projectRoot })
  const instead = `write it as a literal \`value\`, or run \`zbc apply ${env} ${app}\`.`
  const imported = (ref: OutputRef, field: string): never => {
    throw new Error(
      `${field} comes from the import "${ref.from}", which zbc deploy does not apply: ${instead}`,
    )
  }
  return Object.assign(context, {
    secret(key: string, opts?: { field?: string }): never {
      const what = opts?.field ? `${opts.field} "${key}"` : `"${key}"`
      throw new Error(`${what} comes from secrets.yaml, which zbc deploy does not open: ${instead}`)
    },
    output: imported,
    outputValue: imported,
  })
}

async function open(projectRoot: string, envDir: string, target: AppTarget) {
  const instance = findInstance(await discoverInstances(envDir), target.app)
  // The vendored engine's definition: one from before `app` carries none.
  const app = instance._definition.app as BoundApp<unknown> | undefined
  if (!app) {
    throw new Error(
      `Instance "${instance.name}" cannot be deployed this way, as module "${instance.moduleName}" has no app to deploy: ` +
        `run \`zbc apply ${target.env} ${instance.name}\` instead (a Worker of the cloudflare module can, after \`zbc update\`).`,
    )
  }
  const config = parseInstanceConfig(instance)
  return { app, config, context: closedContext(projectRoot, target) }
}

/** Put the checkout's commit live. Answers with one sentence. */
export async function deployInstance(
  projectRoot: string,
  envDir: string,
  target: AppTarget,
  options?: AppDeployOptions,
): Promise<string> {
  const { app, config, context } = await open(projectRoot, envDir, target)
  return app.deploy(config, context, target, options)
}

/** Put the version that was live before live again. Answers with one sentence. */
export async function backInstance(
  projectRoot: string,
  envDir: string,
  target: AppTarget,
  options?: AppBackOptions,
): Promise<string> {
  const { app, config, context } = await open(projectRoot, envDir, target)
  return app.back(config, context, target, options)
}

/** What is live. Reads only. */
export async function liveInstance(
  projectRoot: string,
  envDir: string,
  target: AppTarget,
): Promise<AppLive> {
  const { app, config, context } = await open(projectRoot, envDir, target)
  return app.live(config, context, target)
}
