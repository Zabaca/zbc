/**
 * The bridge's entry point, run under whatever supervisor the install chose (a service on a host, a pod in a cluster), which
 * restarts it on exit 1 and holds on exit 78 (the login is gone). Logs go to stdout and carry no message text.
 */
import { EXIT, exitCodeFor, realClock, runBridge } from './bridge'
import { readConfig } from './config'
import { gramjsPort } from './gramjs'
import { socketUrl, startPush } from './push'
import { spaceClient } from './space'
import { runSync } from './sync'

const log = (line: string) => console.log(`telegram-bridge: ${line}`)

let config: ReturnType<typeof readConfig>
try {
  config = readConfig(process.env)
} catch (e) {
  log(`cannot start: ${(e as Error).message}`)
  process.exit(EXIT.failed)
}

const stop = new AbortController()
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => stop.abort())

const tg = gramjsPort({ apiId: config.apiId, apiHash: config.apiHash, session: config.session })
// With a door configured the bridge syncs to the space; without one it only connects.
const space = config.door
  ? spaceClient({ base: config.door.base, clientId: config.door.clientId, clientSecret: config.door.clientSecret })
  : undefined
let account: string | undefined

const result = await runBridge({
  tg,
  clock: realClock,
  log,
  pingMs: config.pingMs,
  requestTimeoutMs: config.requestTimeoutMs,
  silenceMs: config.silenceMs,
  offlineEveryMs: config.offlineEveryMs,
  signal: stop.signal,
  ...(space && {
    sync: (ctx: { account: string; signal: AbortSignal }) => {
      account = ctx.account
      // The held connection the space nudges the bridge on (src/push.ts); without it, or where the space has no socket path yet, the bridge asks every few seconds as it always did.
      const push =
        config.door && config.push
          ? startPush({
              url: socketUrl(config.door.base),
              headers: { 'cf-access-client-id': config.door.clientId, 'cf-access-client-secret': config.door.clientSecret },
              clock: realClock,
              log,
              signal: ctx.signal,
              netMs: config.netMs,
              pollMs: config.workEveryMs,
            })
          : undefined
      if (!push) log('the held connection is off (TELEGRAM_PUSH=off): asking the space every few seconds')
      return runSync({ tg, state: () => tg.state(), space, account: ctx.account, clock: realClock, log, signal: ctx.signal, workEveryMs: config.workEveryMs, ...(push && { push }) })
    },
  }),
}).then(
  (outcome) => ({ outcome }),
  (error: unknown) => ({ error }),
)

if ('error' in result) log(`stopped on an error: ${(result.error as Error).message}; exiting so the container restarts`)
else if (result.outcome.kind === 'signed-out') {
  // Said once, then the pod's wrapper holds instead of restarting (exit 78): only the owner can sign in again. The space is told too, so its Telegram card says so (best effort: the bridge is about to exit).
  log(`SIGNED OUT: ${result.outcome.reason}. Telegram ended the saved login. Only the owner can sign in again; then deploy the new login (src/sign-in.ts) and restart the bridge.`)
  if (space && account) await space.status(account, 'signed-out', result.outcome.reason).catch(() => {})
} else if (result.outcome.kind === 'silent') {
  log(`heard nothing from Telegram for ${Math.round(result.outcome.quietForMs / 1000)}s; exiting so the container restarts and reconnects`)
} else log('stopped')
process.exit(exitCodeFor(result)) // GramJS leaves handles open after disconnect
