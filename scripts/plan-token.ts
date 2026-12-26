#!/usr/bin/env bun
/**
 * The read-only Cloudflare token production.yml plans with: made for one run,
 * from the root token the Key Broker holds, as `cloudflare-token` makes an
 * apply's. A plan cannot mint, and the deploy token may not read DNS.
 *
 * `mint` prints the token on stdout and nothing else there. It ends by itself
 * within the hour, and `delete` removes it when the job ends.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { loadRunSecrets } from '../packages/cli/src/engine/secrets'
import { cf } from '../packages/cli/templates/infra/modules/cloudflare-api'
import {
  buildPolicies,
  cloudflareTokenModule,
  type PermissionGroup,
} from '../packages/cli/templates/infra/modules/cloudflare-token'

/** The account every declaration of production names. */
export const ACCOUNT_ID = '99a19e584439be0568f33aad0477372b'

/**
 * What the token may read, and the modules of production that read with it.
 * Read only. `cloudflare-token` is not here: its plan reads with the root.
 */
export const PLAN_PERMISSIONS: ReadonlyArray<{ name: string; modules: string[] }> = [
  { name: 'Zone Read', modules: ['cloudflare-zone', 'cloudflare-email'] },
  { name: 'DNS Read', modules: ['cloudflare-zone', 'cloudflare-email'] },
  { name: 'Zone Settings Read', modules: ['cloudflare-zone', 'cloudflare-email'] },
  { name: 'Email Routing Rules Read', modules: ['cloudflare-email'] },
  { name: 'Email Routing Addresses Read', modules: ['cloudflare-email'] },
  { name: 'Email Sending Read', modules: ['cloudflare-email'] },
  { name: 'Workers Scripts Read', modules: ['cloudflare'] },
  { name: 'Workers Routes Read', modules: ['cloudflare'] },
  { name: 'Workers R2 Storage Read', modules: ['r2'] },
]

export const LIFETIME_MINUTES = 55

/**
 * Make the token, and hand `made` its id before anything else can fail. A name
 * Cloudflare does not offer is left out and returned: what needs it reads as
 * "cannot tell", and the rest is still read.
 */
export async function mintPlanToken(
  root: string,
  tokenName: string,
  made: (id: string) => void,
  now: Date = new Date(),
): Promise<{ value: string; missing: string[] }> {
  const account = `/accounts/${ACCOUNT_ID}`
  const offered = await cf<PermissionGroup[]>(root, 'GET', `${account}/tokens/permission_groups`)
  const wanted = PLAN_PERMISSIONS.map((each) => each.name)
  const missing = wanted.filter((name) => !offered.some((group) => group.name === name))
  const groups = offered.filter((group) => wanted.includes(group.name))
  if (groups.length === 0) throw new Error('Cloudflare offers none of the permissions to read with')
  const created = await cf<{ id: string; value: string }>(root, 'POST', `${account}/tokens`, {
    name: tokenName,
    policies: buildPolicies(ACCOUNT_ID, groups, []),
    // Cloudflare takes no fraction of a second.
    expires_on: new Date(now.getTime() + LIFETIME_MINUTES * 60_000)
      .toISOString()
      .replace(/\.\d+Z$/, 'Z'),
  })
  made(created.id)
  return { value: created.value, missing }
}

/** A new token is refused for some seconds: wait until it reads. */
export async function untilItReads(value: string, missing: string[]): Promise<void> {
  const ready = cloudflareTokenModule.ready!
  const config = {
    accountId: ACCOUNT_ID,
    permissions: PLAN_PERMISSIONS.map((each) => each.name).filter((n) => !missing.includes(n)),
  }
  const until = Date.now() + ready.timeoutMs!
  for (;;) {
    try {
      // This probe reads nothing from a context.
      await ready.probe({ tokenValue: value } as never, config as never, {} as never)
      return
    } catch (err) {
      if (Date.now() >= until) throw err
      await new Promise((resolve) => setTimeout(resolve, ready.intervalMs))
    }
  }
}

/** The root token, or the placeholder whose calls the Key Broker makes. */
async function rootToken(): Promise<string> {
  const root = path.resolve(import.meta.dir, '..')
  const secrets = await loadRunSecrets(path.join(root, 'packages/infra/environments/production'))
  const token = secrets.CLOUDFLARE_ROOT_TOKEN
  if (!token) throw new Error('there is no root token to make one with')
  return token
}

if (import.meta.main) {
  const [verb, idFile, noteFile] = process.argv.slice(2)
  // Stdout is the token's alone.
  console.log = console.error
  if (verb === 'mint' && idFile && noteFile) {
    const { GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_JOB } = process.env
    const name = `zbc-plan-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}-${GITHUB_JOB}`
    const { value, missing } = await mintPlanToken(await rootToken(), name, (id) =>
      fs.writeFileSync(idFile, id),
    )
    await untilItReads(value, missing)
    if (missing.length) {
      const note = `The key this plan read with lacks what Cloudflare does not offer by that name: ${missing.join(', ')}.`
      console.error(`::warning::${note}`)
      fs.writeFileSync(noteFile, `${note}\n`)
    }
    process.stdout.write(value)
  } else if (verb === 'delete' && idFile) {
    if (fs.existsSync(idFile)) {
      try {
        const id = fs.readFileSync(idFile, 'utf8').trim()
        await cf(await rootToken(), 'DELETE', `/accounts/${ACCOUNT_ID}/tokens/${id}`)
        console.error(`Deleted the planning token (${id})`)
      } catch (err) {
        console.error(
          `::warning::The planning token was not deleted, and ends by itself within the hour: ${(err as Error).message}`,
        )
      }
    }
  } else {
    console.error('usage: plan-token.ts mint <id-file> <note-file> | delete <id-file>')
    process.exit(2)
  }
}
