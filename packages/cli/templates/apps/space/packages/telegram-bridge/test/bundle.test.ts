import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { buildBridge, configMapData } from '../scripts/bundle'

describe('the pod bundle', () => {
  const files = buildBridge()
  const data = configMapData(files)

  test('has the two entry points and the chunk they share', () => {
    const names = files.map((f) => f.name)
    expect(names).toContain('main.js')
    expect(names).toContain('probe.js')
    expect(names.filter((n) => n.startsWith('main-') || n.startsWith('chunk-')).length).toBeGreaterThan(0)
  })

  test('renders the same data every time, so an unchanged bridge never restarts the pod', () => {
    expect(configMapData(buildBridge())).toEqual(data)
  })

  test('is one gzipped entry per built file, and the entries gunzip back to exactly those files', () => {
    expect(Object.keys(data.binaryData)).toEqual(files.map((f) => `${f.name}.gz`))
    for (const f of files) expect(gunzipSync(Buffer.from(data.binaryData[`${f.name}.gz`]!, 'base64')).equals(f.content)).toBe(true)
  })

  test('fits in a ConfigMap (1 MiB for the whole object) with room to spare', () => {
    const total = Object.entries(data.binaryData).reduce((n, [k, v]) => n + k.length + v.length, 0)
    expect(total).toBeLessThan(700_000)
  })

  test('the hash moves with the code', () => {
    const changed = configMapData(files.map((f, i) => (i === 0 ? { ...f, content: Buffer.concat([f.content, Buffer.from('\n// x')]) } : f)))
    expect(changed.sha).not.toBe(data.sha)
    expect(data.sha).toMatch(/^[0-9a-f]{64}$/)
  })

  test('the bridge boots from the unpacked files and refuses a blank login by name', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bundle-run-'))
    for (const f of files) writeFileSync(join(dir, f.name), f.content)
    const run = Bun.spawnSync(['bun', join(dir, 'main.js')], { env: { PATH: process.env.PATH ?? '', TELEGRAM_API_ID: '1', TELEGRAM_API_HASH: 'x', TELEGRAM_SESSION: '' } })
    expect(run.exitCode).toBe(1)
    expect(run.stdout.toString()).toContain('TELEGRAM_SESSION is not set')
  })
})
