/**
 * Makes the bridge's own Telegram login, once, on the owner's machine, and writes it straight into the sops file the bridge's deploy reads (`TELEGRAM_SESSION`). Run by the owner, never by an
 * agent: it needs the code Telegram sends to the owner's Telegram app and, if two-step verification is on, the password. Nothing it asks for is echoed to anything but the owner's terminal, and the
 * login is never printed.
 *
 *   bun packages/telegram-bridge/src/sign-in.ts <secrets.yaml>      (or TELEGRAM_SECRETS_FILE=<secrets.yaml>)
 *
 * The file is the sops file of the environment that deploys the bridge; it must already hold TELEGRAM_API_ID and TELEGRAM_API_HASH (the app registration made on Telegram's developer site).
 *
 * It refuses to keep a login for an account without two-step verification: Telegram only asks
 * for the password when the account has one, so a sign-in that was never asked for it is
 * ended (logged out) and nothing is saved. Two-step verification is what stops a thief who
 * holds this login from taking the account over, so the owner turns it on first (Telegram,
 * Settings, Privacy and Security, Two-Step Verification).
 *
 * The login is NEW: it shows in Telegram, Settings, Devices under the bridge's device name (`DEVICE_MODEL`, gramjs.ts) and can be ended there without ending any other login of the owner's. It is
 * not used on this machine afterwards: a login used in two places at once can be ended by Telegram, so this script disconnects without logging out and the bridge is the only place that connects.
 */
import { resolve } from 'node:path'
import { Api, TelegramClient, sessions } from 'telegram'
import { clientOptions, DEVICE_MODEL } from './gramjs'
import { ask, askHidden } from './prompt'

const file = process.argv[2] ?? process.env.TELEGRAM_SECRETS_FILE
if (!file) {
  console.error('Name the sops file the bridge deploys from: bun src/sign-in.ts <secrets.yaml> (or set TELEGRAM_SECRETS_FILE).')
  process.exit(2)
}
const SECRETS = resolve(file)

/** One top-level key of the sops file, decrypted when asked for and returned, never printed; an error names the key and never the value. */
const secret = (key: string): string => {
  const p = Bun.spawnSync(['sops', '-d', '--extract', `["${key}"]`, SECRETS])
  if (p.exitCode !== 0) throw new Error(`sops could not decrypt ${key}`)
  return p.stdout.toString().trim()
}

const apiId = Number(secret('TELEGRAM_API_ID'))
const apiHash = secret('TELEGRAM_API_HASH')

console.log(`This makes a new Telegram login named "${DEVICE_MODEL}" for the bridge.`)
console.log('Telegram will send a code to your Telegram app (the chat called Telegram). Type it here when asked.\n')

let passwordAsked = false
const client = new TelegramClient(new sessions.StringSession(''), apiId, apiHash, clientOptions)
try {
  await client.start({
    phoneNumber: () => ask('Your phone number, with country code (for example +1...): '),
    phoneCode: () => ask('The code Telegram sent you: '),
    password: async () => {
      passwordAsked = true
      return askHidden('Your two-step verification password (not shown): ')
    },
    onError: (e) => {
      console.error(`Telegram said: ${e.message}`)
      return Promise.resolve(true) // true stops the sign-in; false would retry in a loop on a wrong code, and Telegram rate-limits that
    },
  })

  if (!passwordAsked) {
    // Telegram asks for the password only when the account has two-step verification. End the login just made.
    await client.invoke(new Api.auth.LogOut())
    console.error('\nThis account has no two-step verification, so nothing was saved and the new login was ended.')
    console.error('Turn it on first (Telegram, Settings, Privacy and Security, Two-Step Verification), then run this again.')
    try {
      await client.disconnect()
    } catch {}
    process.exit(1)
  }

  const session = (client.session as InstanceType<typeof sessions.StringSession>).save()
  const set = Bun.spawnSync(['sops', 'set', '--value-stdin', SECRETS, '["TELEGRAM_SESSION"]'], { stdin: new TextEncoder().encode(JSON.stringify(session)) })
  if (set.exitCode !== 0) throw new Error(`sops could not write TELEGRAM_SESSION: ${set.stderr.toString().trim()}`)

  console.log(`\nSigned in. The login is saved in ${SECRETS} (encrypted to that file's recipients).`)
  console.log(`Check Telegram, Settings, Devices: a session named "${DEVICE_MODEL}" should be listed. Do not end it.`)
  console.log('Next: commit that file (it is encrypted), then deploy the bridge with it and restart it (inbox runbook, inbox-telegram-bridge.md).')
} finally {
  // Disconnect only. Logging out would end the login just made (it is done only above, to refuse a login we will not keep).
  try {
    await client.disconnect()
  } catch {}
}
process.exit(0)
