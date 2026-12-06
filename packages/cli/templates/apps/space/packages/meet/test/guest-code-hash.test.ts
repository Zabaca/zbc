import { describe, expect, test } from 'bun:test'
import { generateCredentialKey } from '@space/workspace'
import { createGuestApp } from '../src/space-guests'
import { GUEST_API } from '../src/model'
import { sha256Hex } from '../src/door'
import { OWNER, harness } from './helpers'
import { actors } from './workspace.helpers'

/**
 * A GUEST'S SIGN-IN CODE IS KEPT AS A KEYED HASH where the Worker holds the install's credential key. The code is six digits, so a plain hash of it that a trace of the statement kept for a week could be turned back
 * into the code by trying a million; a keyed one cannot, by anyone without the key (packages/workspace/src/credential-vault.ts). Without the key the hash is the plain one it always was, so an install that has not
 * taken the key signs guests in exactly as before. The codes live ten minutes: a key set or removed between asking and entering costs a guest one new code.
 */

const SPACE = 'https://space.northfield.example'
const EMAIL = 'gus@client.test'

async function asked(credentialKey?: string) {
  const h = await harness({ devBypass: false, ...(credentialKey && { credentialKey }) })
  const guests = createGuestApp(() => h.deps)
  const a = actors(h)
  const room = await a.tm(OWNER, 'POST', '/channels', { name: 'Acme', privacy: 'private' })
  await a.tm(OWNER, 'POST', `/channels/${room.json.conversation.id}/invite`, { email: EMAIL, name: 'Gus' })
  const post = (path: string, body: unknown) => guests.request(`${SPACE}${GUEST_API}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  expect((await post('/auth/request', { email: EMAIL })).status).toBe(200)
  const code = /(\d{6})/.exec(h.mail.at(-1)?.subject ?? '')?.[1] as string
  const stored = h.workspaceSql.all<{ code_hash: string }>('SELECT code_hash FROM codes WHERE email = ?', EMAIL)[0]?.code_hash
  return { post, code, stored }
}

describe('a guest’s sign-in code', () => {
  test('with the credential key is kept as a keyed hash, and signs the guest in', async () => {
    const { post, code, stored } = await asked(generateCredentialKey())
    expect(stored).toMatch(/^[0-9a-f]{64}$/)
    expect(stored).not.toBe(await sha256Hex(`${EMAIL}:${code}`))
    expect((await post('/auth/verify', { email: EMAIL, code })).status).toBe(200)
  })

  test('without it is kept as it always was, and signs the guest in', async () => {
    const { post, code, stored } = await asked()
    expect(stored).toBe(await sha256Hex(`${EMAIL}:${code}`))
    expect((await post('/auth/verify', { email: EMAIL, code })).status).toBe(200)
  })

  test('a wrong code is refused under the key', async () => {
    const { post, code } = await asked(generateCredentialKey())
    const wrong = code === '000000' ? '111111' : '000000'
    expect((await post('/auth/verify', { email: EMAIL, code: wrong })).status).toBe(401)
  })
})
