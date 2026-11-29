import { afterEach, describe, expect, test } from 'bun:test'
import { execSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { parse as parseYaml } from 'yaml'
import { loadSecrets, writeSecrets } from './secrets'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
  delete process.env.SOPS_AGE_KEY
})

/** A project root with one environment directory, and an age key when asked. */
function project(opts: { sops: boolean }): { root: string; envDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-secrets-'))
  roots.push(root)
  const envDir = path.join(root, 'packages/infra/environments/production')
  fs.mkdirSync(envDir, { recursive: true })
  if (opts.sops) {
    const key = execSync('age-keygen 2>/dev/null').toString()
    process.env.SOPS_AGE_KEY = key.match(/AGE-SECRET-KEY-\S+/)![0]
    fs.writeFileSync(
      path.join(root, '.sops.yaml'),
      `creation_rules:\n  - age: ${key.match(/public key: (\S+)/)![1]}\n`,
    )
  }
  return { root, envDir }
}

/**
 * What `ctx.storeSecret` does on disk: one key into the environment's
 * secrets.yaml, through sops, with the value on stdin so it is in no process
 * listing.
 */
describe('writeSecrets with the value on stdin', () => {
  // A value with everything a shell or a YAML scalar would mangle.
  const awkward = 'p@ss "quoted" \'single\' $HOME `tick` \\back\nsecond line: x'

  test('a key is added to an encrypted file, the others untouched, nothing in plaintext', async () => {
    const { root, envDir } = project({ sops: true })
    await writeSecrets(root, envDir, { EXISTING: 'kept-value' })
    await writeSecrets(root, envDir, { DOOR_CLIENT_SECRET: awkward }, { valueViaStdin: true })

    const onDisk = fs.readFileSync(path.join(envDir, 'secrets.yaml'), 'utf8')
    expect(parseYaml(onDisk).sops).toBeDefined()
    expect(onDisk).not.toContain('p@ss')
    expect(onDisk).not.toContain('kept-value')
    expect(await loadSecrets(envDir)).toEqual({
      EXISTING: 'kept-value',
      DOOR_CLIENT_SECRET: awkward,
    })
  })

  test('an existing key is replaced', async () => {
    const { root, envDir } = project({ sops: true })
    await writeSecrets(root, envDir, { K: 'first-value' })
    await writeSecrets(root, envDir, { K: 'second-value' }, { valueViaStdin: true })
    expect(await loadSecrets(envDir)).toEqual({ K: 'second-value' })
  })

  test('with no secrets.yaml yet, one is created encrypted', async () => {
    const { root, envDir } = project({ sops: true })
    await writeSecrets(root, envDir, { K: awkward }, { valueViaStdin: true })
    const onDisk = fs.readFileSync(path.join(envDir, 'secrets.yaml'), 'utf8')
    expect(onDisk).toContain('ENC[')
    expect(await loadSecrets(envDir)).toEqual({ K: awkward })
  })

  test('a project with no .sops.yaml keeps its plain file plain', async () => {
    const { root, envDir } = project({ sops: false })
    await writeSecrets(root, envDir, { A: '1' })
    await writeSecrets(root, envDir, { B: awkward }, { valueViaStdin: true })
    expect(await loadSecrets(envDir)).toEqual({ A: '1', B: awkward })
  })
})
