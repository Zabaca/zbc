/**
 * What the bridge reads from its environment. That is the process's
 * environment, as the install's deploy hands it over (from the sops file of the environment that
 * deploys the bridge); the sign-in script reads and writes the same names in that sops file.
 *
 * Errors name the variable and never its value.
 */
import { BRIDGE_SILENCE_DEFAULT_MS } from '../../inbox/src/telegram/wire'

export interface BridgeConfig {
  apiId: number
  apiHash: string
  session: string
  pingMs: number
  requestTimeoutMs: number
  silenceMs: number
  offlineEveryMs: number
  /** How often the space is asked for work, which is the heartbeat, while there is no held connection (the switch is off, the line is down or the space is older). */
  workEveryMs: number
  /** Whether the bridge holds a connection the space nudges it on (`TELEGRAM_PUSH`, on unless it says off). Only with a door. */
  push: boolean
  /** How often the bridge asks the space on its own while the held connection is up, so a nudge that never arrived is found within this long. */
  netMs: number
  door?: DoorConfig
}

const need = (env: Record<string, string | undefined>, key: string): string => {
  const v = env[key]?.trim()
  if (!v) throw new Error(`${key} is not set`)
  return v
}

const ms = (env: Record<string, string | undefined>, key: string, fallback: number): number => {
  const raw = env[key]
  if (raw === undefined || raw === '') return fallback
  if (!/^\d+$/.test(raw) || Number(raw) < 1000) throw new Error(`${key} must be a whole number of milliseconds, at least 1000`)
  return Number(raw)
}

/**
 * The bridge's door on the space: the address of its path and its service token. All three blank means no door yet (the bridge connects and pushes nothing);
 * some set and some blank is a mistake named by variable.
 */
export interface DoorConfig {
  /** "https://space.northfield.example/agent/telegram" */
  base: string
  clientId: string
  clientSecret: string
}

function readDoor(env: Record<string, string | undefined>): DoorConfig | undefined {
  const keys = ['TELEGRAM_DOOR_URL', 'TELEGRAM_DOOR_CLIENT_ID', 'TELEGRAM_DOOR_CLIENT_SECRET'] as const
  const set = keys.filter((k) => (env[k] ?? '').trim() !== '')
  if (set.length === 0) return undefined
  for (const k of keys) need(env, k)
  const base = need(env, 'TELEGRAM_DOOR_URL')
  if (!/^https:\/\/[^\s/]+(\/[^\s]*)?$/.test(base)) throw new Error('TELEGRAM_DOOR_URL must be an https address')
  return { base, clientId: need(env, 'TELEGRAM_DOOR_CLIENT_ID'), clientSecret: need(env, 'TELEGRAM_DOOR_CLIENT_SECRET') }
}

/** An on or off switch, on when it is not set. Anything else is refused by name: a typo must not leave a thing on that someone meant to turn off. */
const readSwitch = (env: Record<string, string | undefined>, key: string): boolean => {
  const raw = (env[key] ?? '').trim().toLowerCase()
  if (raw === '' || raw === 'on') return true
  if (raw === 'off') return false
  throw new Error(`${key} must be on or off`)
}

export function readConfig(env: Record<string, string | undefined>): BridgeConfig {
  const apiId = need(env, 'TELEGRAM_API_ID')
  if (!/^\d+$/.test(apiId)) throw new Error('TELEGRAM_API_ID must be a whole number')
  const door = readDoor(env)
  return {
    ...(door && { door }),
    workEveryMs: ms(env, 'BRIDGE_WORK_MS', 3000),
    push: readSwitch(env, 'TELEGRAM_PUSH'),
    netMs: ms(env, 'BRIDGE_NET_MS', 60_000),
    apiId: Number(apiId),
    apiHash: need(env, 'TELEGRAM_API_HASH'),
    session: need(env, 'TELEGRAM_SESSION'),
    // A ping a minute; "a few minutes" of silence restarts the connection; the status is repeated every five minutes.
    pingMs: ms(env, 'BRIDGE_PING_MS', 60_000),
    requestTimeoutMs: ms(env, 'BRIDGE_REQUEST_TIMEOUT_MS', 30_000),
    silenceMs: ms(env, 'BRIDGE_SILENCE_MS', BRIDGE_SILENCE_DEFAULT_MS),
    offlineEveryMs: ms(env, 'BRIDGE_OFFLINE_EVERY_MS', 300_000),
  }
}
