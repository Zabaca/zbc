#!/usr/bin/env bun
// The install's CREDENTIAL KEY: the secret that seals the credentials the stores keep (the Gmail refresh token, a browser's push keys; src/credential-vault.ts). Run on the operator's machine, which decrypts the secrets file:
//
//   bun packages/workspace/scripts/credential-key.ts production   make it and write it into the install's secrets file (prints nothing of it)
//   bun packages/workspace/scripts/credential-key.ts check        say whether the secrets file holds one, and that it is whole (prints nothing of it)
//
// It works the secrets file of the install the environment names: SPACE_DECLARATION, with SPACE_SECRETS or the secrets.yaml beside it (scripts/project-env.ts). Nothing falls back to a company's file.
//
// `production` writes SPACE_CREDENTIAL_KEY through `sops set --value-stdin`, so the key is never printed, never on a command line and never in a file in the clear. THERE IS NO `--replace`: a value sealed under one key
// does not open under another, so a second key would lose every credential sealed under the first (every connected Gmail account would have to be connected again, and notifications turned on again in every browser). The
// command refuses when the file already holds one, and says so. Nothing here deploys: the key reaches the Worker on the next apply of the install (the install file names it under `secrets.credentials.key`).

import { CREDENTIAL_KEY_SECRET, generateCredentialKey, parseCredentialKey } from '../src/credential-vault'
import { HOW_TO_NAME_THE_INSTALL, projectEnv } from './project-env'

export interface CredentialKeyPorts {
  generate: () => string
  /** The secret as the secrets file holds it, or null when the file holds none. Throws when sops cannot read the file at all. */
  readSecret: () => string | null
  /** Write the secret into the secrets file. */
  writeSecret: (value: string) => void
}

const USAGE = `Usage: credential-key.ts production | check
  production  make ${CREDENTIAL_KEY_SECRET} and write it into the install's secrets file (refuses when it holds one; there is no replacing it)
  check       say whether the secrets file holds a whole ${CREDENTIAL_KEY_SECRET}`

/** sops's word for a key the file does not hold, as opposed to a file it could not read. */
export const SOPS_KEY_ABSENT = /component \[.*\] not found/

/** What the command does, over ports, so a test can run it with no sops and no files. */
export async function runCredentialKey(args: string[], ports: CredentialKeyPorts): Promise<{ output: string; exitCode: number }> {
  try {
    return await run(args, ports)
  } catch (error) {
    // sops could not decrypt or write the file: say so, and never read it as "no key" (that would write a second one).
    return { output: error instanceof Error ? error.message : String(error), exitCode: 1 }
  }
}

async function run(args: string[], ports: CredentialKeyPorts): Promise<{ output: string; exitCode: number }> {
  const [command, ...rest] = args
  if (rest.length > 0) return { output: USAGE, exitCode: 2 }
  if (command === 'check') {
    const held = ports.readSecret()
    if (held === null) return { output: `The secrets file holds no ${CREDENTIAL_KEY_SECRET}. \`production\` makes one.`, exitCode: 1 }
    const parsed = parseCredentialKey(held)
    return parsed !== null && 'bytes' in parsed
      ? { output: `The secrets file holds a whole ${CREDENTIAL_KEY_SECRET}.`, exitCode: 0 }
      : { output: `The secrets file holds a ${CREDENTIAL_KEY_SECRET} that is not 32 bytes in base64, so the Worker will not use it. Do not replace it by running this again: fix it by hand only if nothing was ever sealed under it.`, exitCode: 1 }
  }
  if (command === 'production') {
    if (ports.readSecret() !== null)
      return {
        output: `The secrets file already holds ${CREDENTIAL_KEY_SECRET}. It is never replaced: a value sealed under one key does not open under another, so a second key would lose every sealed credential (Gmail accounts connected again, notifications turned on again in each browser).`,
        exitCode: 1,
      }
    const made = ports.generate()
    const parsed = parseCredentialKey(made)
    if (parsed === null || !('bytes' in parsed)) return { output: 'The key made was not 32 bytes. Nothing was written.', exitCode: 1 }
    ports.writeSecret(made)
    return {
      output: `Wrote ${CREDENTIAL_KEY_SECRET} into the secrets file. It reaches the Worker on the next \`bunx @zabaca/zbc apply\` of the install, once its install file names it under secrets.credentials.key. Back the secrets file up as you do the rest: this key cannot be made again.`,
      exitCode: 0,
    }
  }
  return { output: USAGE, exitCode: 2 }
}

if (import.meta.main) {
  const named = process.env.SPACE_SOPS_FILE ?? projectEnv()?.secrets
  const secretsFile = (): string => {
    if (!named) throw new Error(`${HOW_TO_NAME_THE_INSTALL} Or set SPACE_SOPS_FILE to its sops file.`)
    return named
  }
  const index = `["${CREDENTIAL_KEY_SECRET}"]`
  const result = await runCredentialKey(process.argv.slice(2), {
    generate: generateCredentialKey,
    readSecret: () => {
      const out = Bun.spawnSync(['sops', '-d', '--extract', index, secretsFile()])
      if (out.exitCode === 0) return out.stdout.toString().trim()
      const said = out.stderr.toString().trim()
      if (SOPS_KEY_ABSENT.test(said)) return null
      throw new Error(`sops could not read the secrets file, so nothing was written: ${said}`)
    },
    writeSecret: (value) => {
      // The value goes on stdin as JSON (a string), never as an argument a process listing would show.
      const out = Bun.spawnSync(['sops', 'set', '--value-stdin', secretsFile(), index], { stdin: new TextEncoder().encode(JSON.stringify(value)) })
      if (out.exitCode !== 0) throw new Error(`sops could not write ${CREDENTIAL_KEY_SECRET}: ${out.stderr.toString().trim()}`)
    },
  })
  console.log(result.output)
  process.exit(result.exitCode)
}
