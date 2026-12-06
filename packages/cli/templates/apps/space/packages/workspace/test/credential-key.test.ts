import { describe, expect, test } from 'bun:test'
import { runCredentialKey, type CredentialKeyPorts } from '../scripts/credential-key'
import { CREDENTIAL_KEY_SECRET, generateCredentialKey, parseCredentialKey } from '../src/credential-vault'

/**
 * The command that makes the install's credential key, over fake ports: no sops, no files. That the key is never printed, and that one already held is never replaced (a second key would lose every sealed credential).
 */

function ports(held: string | null = null) {
  const state = { secret: held, writes: 0 }
  const p: CredentialKeyPorts = {
    generate: generateCredentialKey,
    readSecret: () => state.secret,
    writeSecret: (value) => {
      state.secret = value
      state.writes += 1
    },
  }
  return { p, state }
}

describe('production', () => {
  test('writes a whole key into the secrets file and prints nothing of it', async () => {
    const { p, state } = ports()
    const result = await runCredentialKey(['production'], p)
    expect(result.exitCode).toBe(0)
    const parsed = parseCredentialKey(state.secret ?? undefined)
    expect(parsed !== null && 'bytes' in parsed).toBe(true)
    expect(result.output).not.toContain(state.secret ?? 'no key')
    expect(result.output).toContain(CREDENTIAL_KEY_SECRET)
  })

  test('refuses when the file holds a key, and there is no flag that replaces it', async () => {
    const existing = generateCredentialKey()
    const { p, state } = ports(existing)
    const refused = await runCredentialKey(['production'], p)
    expect(refused.exitCode).toBe(1)
    expect(refused.output).toContain('never replaced')
    expect(refused.output).not.toContain(existing)
    expect((await runCredentialKey(['production', '--replace'], p)).exitCode).toBe(2)
    expect(state.secret).toBe(existing)
    expect(state.writes).toBe(0)
  })

  test('a file sops could not read is not taken for one that holds no key', async () => {
    const { p, state } = ports()
    p.readSecret = () => {
      throw new Error('sops could not read the secrets file')
    }
    const result = await runCredentialKey(['production'], p)
    expect(result.exitCode).toBe(1)
    expect(state.writes).toBe(0)
  })
})

describe('check', () => {
  test('says whether the file holds a whole key, and prints nothing of it', async () => {
    const key = generateCredentialKey()
    expect((await runCredentialKey(['check'], ports(key).p)).exitCode).toBe(0)
    const none = await runCredentialKey(['check'], ports().p)
    expect(none.exitCode).toBe(1)
    const broken = await runCredentialKey(['check'], ports('not-a-key').p)
    expect(broken.exitCode).toBe(1)
    expect(broken.output).not.toContain('not-a-key')
  })

  test('with anything else is the usage', async () => {
    expect((await runCredentialKey([], ports().p)).exitCode).toBe(2)
    expect((await runCredentialKey(['nope'], ports().p)).exitCode).toBe(2)
  })
})
