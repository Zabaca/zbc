import { afterEach, describe, expect, test } from 'bun:test'
import { assertWithinCloudflare } from '../test-support/cloudflare-limits'
import { allowPlaintextCredentials, assertNoCredential, forgetCredentials, watchCredential } from '../test-support/credential-guard'

/**
 * THE GUARD THAT SAYS A CREDENTIAL NEVER REACHES A STATEMENT (test-support/credential-guard.ts), which every package's SQLite stand-in runs a statement past through `assertWithinCloudflare`. A fake that hands a credential
 * out watches it; a statement whose text or bound values hold one fails, and the failure names the credential and never prints it. Held here: what it catches (a bound value, a value inside a JSON blob, the statement's own
 * text, bytes), what it lets pass (a sealed value, a short word, nothing watched), and the one way round it for rows a test seeds in the old shape.
 */

afterEach(forgetCredentials)

describe('what the guard catches', () => {
  test('a watched credential bound to a statement, by itself or inside a larger value', () => {
    watchCredential('refresh-token-9', 'a Gmail refresh token')
    expect(() => assertNoCredential('UPDATE mailbox SET refresh_token = ?1', ['refresh-token-9'])).toThrow(/binds a Gmail refresh token \(as \?1\)/)
    expect(() => assertNoCredential('INSERT INTO setting VALUES (?1, ?2)', ['k', JSON.stringify({ token: 'refresh-token-9', code: null })])).toThrow(/as \?2/)
    expect(() => assertNoCredential('INSERT INTO t VALUES (?1)', [new TextEncoder().encode('xx refresh-token-9 xx')])).toThrow(/binds a Gmail refresh token/)
  })

  test('a watched credential in the statement’s own text', () => {
    watchCredential('refresh-token-9', 'a Gmail refresh token')
    expect(() => assertNoCredential(`UPDATE mailbox SET refresh_token = 'refresh-token-9'`, [])).toThrow(/text holds a Gmail refresh token/)
  })

  test('through the check every stand-in runs, so one call site covers the five stores', () => {
    watchCredential('refresh-token-9', 'a Gmail refresh token')
    expect(() => assertWithinCloudflare('SELECT ?1', ['refresh-token-9'])).toThrow(/binds a Gmail refresh token/)
    expect(() => assertWithinCloudflare('SELECT ?1', ['seal1.abcdef12.AAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBBBB'])).not.toThrow()
  })

  test('the failure names the credential and never prints its value', () => {
    watchCredential('refresh-token-9', 'a Gmail refresh token')
    try {
      assertNoCredential('UPDATE mailbox SET refresh_token = ?1', ['refresh-token-9'])
      throw new Error('should have thrown')
    } catch (error) {
      expect((error as Error).message).not.toContain('refresh-token-9')
    }
  })
})

describe('what it lets pass', () => {
  test('a sealed value, other values, numbers and nulls, and everything when nothing is watched', () => {
    expect(() => assertNoCredential('SELECT ?1', ['refresh-token-9'])).not.toThrow()
    watchCredential('refresh-token-9', 'a Gmail refresh token')
    expect(() => assertNoCredential('SELECT ?1, ?2, ?3, ?4', ['seal1.x', 7, null, 'other-token-1'])).not.toThrow()
  })

  test('a value too short to be a credential is not watched, so a word does not fail an innocent statement', () => {
    watchCredential('dev', 'a short word')
    expect(() => assertNoCredential('SELECT ?1', ['dev'])).not.toThrow()
  })

  test('rows a test seeds in the old shape, written inside the one allowance', () => {
    watchCredential('refresh-token-9', 'a Gmail refresh token')
    expect(allowPlaintextCredentials(() => assertNoCredential('UPDATE mailbox SET refresh_token = ?1', ['refresh-token-9']))).toBeUndefined()
    expect(() => assertNoCredential('UPDATE mailbox SET refresh_token = ?1', ['refresh-token-9'])).toThrow()
  })
})
