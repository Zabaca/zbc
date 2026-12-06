import { describe, expect, test } from 'bun:test'
import { CREDENTIAL_KEY_SECRET, CredentialError, createCredentialVault, generateCredentialKey, parseCredentialKey } from '../src/credential-vault'

/**
 * THE CREDENTIAL VAULT (src/credential-vault.ts): what a credential becomes before it is bound to a statement, and what that does and does not promise. The seal is AES-256-GCM with a fresh nonce every time and the
 * credential's place as associated data; the key is a Worker secret. Held here: a round trip, that two seals of one value differ, that a value moved to another place or another key or edited does not open, that the
 * old plaintext shape is read as it was and said so, what a missing or malformed key does, and the keyed hash.
 */

const key = () => generateCredentialKey()
const place = 'gmail-refresh-token|tessa@example.test'

describe('the key', () => {
  test('is 32 bytes in base64; anything else is no key, and a malformed one says so', () => {
    expect(parseCredentialKey(undefined)).toBeNull()
    expect(parseCredentialKey('   ')).toBeNull()
    expect(parseCredentialKey(key())).toHaveProperty('bytes')
    expect(parseCredentialKey(btoa('short'))).toMatchObject({ problem: expect.stringContaining('32 bytes') })
    expect(parseCredentialKey('%%%')).toMatchObject({ problem: expect.stringContaining(CREDENTIAL_KEY_SECRET) })
    expect(createCredentialVault(btoa('short')).problem).toContain('32 bytes')
    expect(createCredentialVault(btoa('short')).keyed).toBe(false)
  })

  test('a new one is made of random bytes, never the same twice', () => {
    expect(key()).not.toBe(key())
    expect(atob(key())).toHaveLength(32)
  })
})

describe('sealing', () => {
  test('a credential opens to itself, and the sealed text holds neither it nor its length class', async () => {
    const vault = createCredentialVault(key())
    const plain = '1//0gAbCdEfGhIjKlMnOpQrStUvWxYz-refresh'
    const sealed = await vault.seal(plain, place)
    expect(sealed).toMatch(/^seal1\.[0-9a-f]{8}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/)
    expect(sealed).not.toContain(plain)
    expect(vault.isSealed(sealed)).toBe(true)
    expect(await vault.open(sealed, place)).toEqual({ value: plain, legacy: false })
  })

  test('two seals of one value differ (a fresh nonce each time), and both open', async () => {
    const vault = createCredentialVault(key())
    const [a, b] = [await vault.seal('same', place), await vault.seal('same', place)]
    expect(a).not.toBe(b)
    expect((await vault.open(a, place)).value).toBe('same')
    expect((await vault.open(b, place)).value).toBe('same')
  })

  test('a value moved to another place does not open there', async () => {
    const vault = createCredentialVault(key())
    const sealed = await vault.seal('token', place)
    await expect(vault.open(sealed, 'gmail-refresh-token|someone-else@example.test')).rejects.toMatchObject({ reason: 'wrong-place' })
  })

  test('an edited value does not open', async () => {
    const vault = createCredentialVault(key())
    const sealed = await vault.seal('token', place)
    const parts = sealed.split('.')
    const last = parts[3] as string
    parts[3] = `${last.slice(0, -2)}${last.endsWith('AA') ? 'BB' : 'AA'}`
    await expect(vault.open(parts.join('.'), place)).rejects.toBeInstanceOf(CredentialError)
  })

  test('a value sealed under another key is told apart from a damaged one', async () => {
    const sealed = await createCredentialVault(key()).seal('token', place)
    await expect(createCredentialVault(key()).open(sealed, place)).rejects.toMatchObject({ reason: 'other-key' })
  })

  test('the same key is the same vault in another Worker: a value sealed in one opens in the next', async () => {
    const k = key()
    const sealed = await createCredentialVault(k).seal('token', place)
    expect((await createCredentialVault(k).open(sealed, place)).value).toBe('token')
  })
})

describe('what was kept before sealing', () => {
  test('is read as it was and said to be legacy, with a key or without', async () => {
    expect(await createCredentialVault(key()).open('1//plain-refresh-token', place)).toEqual({ value: '1//plain-refresh-token', legacy: true })
    expect(await createCredentialVault(undefined).open('1//plain-refresh-token', place)).toEqual({ value: '1//plain-refresh-token', legacy: true })
  })
})

describe('with no key', () => {
  test('nothing is sealed, a sealed value is refused in words, and nothing is keyed', async () => {
    const none = createCredentialVault(undefined)
    expect(none.keyed).toBe(false)
    expect(none.problem).toBeNull()
    await expect(none.seal('token', place)).rejects.toMatchObject({ reason: 'no-key', message: expect.stringContaining(CREDENTIAL_KEY_SECRET) })
    const sealed = await createCredentialVault(key()).seal('token', place)
    await expect(none.open(sealed, place)).rejects.toMatchObject({ reason: 'no-key' })
    expect(await none.mac('guest-code', 'x')).toBeNull()
  })
})

describe('the keyed hash', () => {
  test('is the same for the same key and message and cannot be computed without the key; a purpose and a message are told apart', async () => {
    const k = key()
    const a = createCredentialVault(k)
    const first = await a.mac('guest-code', 'tessa@example.test:123456')
    expect(first).toMatch(/^[0-9a-f]{64}$/)
    expect(await createCredentialVault(k).mac('guest-code', 'tessa@example.test:123456')).toBe(first)
    expect(await createCredentialVault(key()).mac('guest-code', 'tessa@example.test:123456')).not.toBe(first)
    expect(await a.mac('other-purpose', 'tessa@example.test:123456')).not.toBe(first)
    expect(await a.mac('guest-code', 'tessa@example.test:123457')).not.toBe(first)
  })
})
