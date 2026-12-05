import { describe, expect, test } from 'bun:test'
import { readConfig } from '../src/config'

const env = { TELEGRAM_API_ID: '12345', TELEGRAM_API_HASH: 'abc', TELEGRAM_SESSION: 'sess' }

describe('readConfig', () => {
  test('defaults: a ping a minute, five minutes of silence', () => {
    expect(readConfig(env)).toEqual({ apiId: 12345, apiHash: 'abc', session: 'sess', pingMs: 60_000, requestTimeoutMs: 30_000, silenceMs: 300_000, offlineEveryMs: 300_000, workEveryMs: 3000, push: true, netMs: 60_000 })
  })

  test('a missing or blank key is refused by name, never by value', () => {
    expect(() => readConfig({ ...env, TELEGRAM_SESSION: '' })).toThrow('TELEGRAM_SESSION is not set')
    expect(() => readConfig({ ...env, TELEGRAM_API_HASH: undefined })).toThrow('TELEGRAM_API_HASH is not set')
    const bad = { ...env, TELEGRAM_API_ID: 'not-a-number' }
    try {
      readConfig(bad)
    } catch (e) {
      expect((e as Error).message).not.toContain('not-a-number')
    }
  })

  test('timings are whole milliseconds, at least a second', () => {
    expect(readConfig({ ...env, BRIDGE_PING_MS: '5000' }).pingMs).toBe(5000)
    expect(() => readConfig({ ...env, BRIDGE_PING_MS: '5' })).toThrow('BRIDGE_PING_MS')
    expect(() => readConfig({ ...env, BRIDGE_SILENCE_MS: 'soon' })).toThrow('BRIDGE_SILENCE_MS')
  })

  test('the held connection is on unless TELEGRAM_PUSH says off, and the bridge asks on its own once a minute while it is up', () => {
    expect(readConfig(env).push).toBe(true)
    expect(readConfig({ ...env, TELEGRAM_PUSH: 'on' }).push).toBe(true)
    expect(readConfig({ ...env, TELEGRAM_PUSH: 'off' }).push).toBe(false)
    expect(readConfig({ ...env, TELEGRAM_PUSH: ' OFF ' }).push).toBe(false)
    expect(readConfig({ ...env, BRIDGE_NET_MS: '30000' }).netMs).toBe(30_000)
    expect(() => readConfig({ ...env, BRIDGE_NET_MS: '5' })).toThrow('BRIDGE_NET_MS')
  })

  test('a switch that is neither on nor off is refused by name, so a typo cannot silently leave the connection on', () => {
    expect(() => readConfig({ ...env, TELEGRAM_PUSH: 'of' })).toThrow('TELEGRAM_PUSH must be on or off')
  })
})
