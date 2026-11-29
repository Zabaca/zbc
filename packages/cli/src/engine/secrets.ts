import * as path from 'node:path'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'

export async function loadSecrets(envDir: string): Promise<Record<string, string>> {
  const secretsPath = path.join(envDir, 'secrets.yaml')
  const file = Bun.file(secretsPath)

  if (!(await file.exists())) {
    return {}
  }

  const raw = await file.text()
  const parsed = parseYaml(raw)

  // Check if this is a SOPS-encrypted file (has a "sops" key)
  if (parsed?.sops) {
    const { decryptSops } = await import('sops-age')
    const decrypted = await decryptSops({ path: secretsPath })

    if (typeof decrypted !== 'object' || decrypted === null) {
      throw new Error(`secrets.yaml in ${envDir} did not decrypt to an object`)
    }

    return decrypted as Record<string, string>
  }

  // Plain YAML (unencrypted) — used in development
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error(`secrets.yaml in ${envDir} is not a valid object`)
  }

  return parsed as Record<string, string>
}

/**
 * Merge `values` into the environment's secrets.yaml. With a `.sops.yaml` at
 * the project root, writes go through sops so plaintext never lands on disk:
 * `sops set` per key into an existing encrypted file, or a stdin-piped
 * `sops -e` (with --filename-override so creation rules match) to create one.
 * Without `.sops.yaml`, falls back to plain YAML (development mode, mirroring
 * loadSecrets).
 */
export async function writeSecrets(
  projectRoot: string,
  envDir: string,
  values: Record<string, string>,
  opts: { valueViaStdin?: boolean } = {},
): Promise<void> {
  const secretsPath = path.join(envDir, 'secrets.yaml')
  const file = Bun.file(secretsPath)
  const exists = await file.exists()
  const hasSopsConfig = await Bun.file(path.join(projectRoot, '.sops.yaml')).exists()

  if (!hasSopsConfig) {
    const existing = exists ? (parseYaml(await file.text()) ?? {}) : {}
    await Bun.write(secretsPath, stringifyYaml({ ...existing, ...values }))
    return
  }

  const alreadyEncrypted = exists && parseYaml(await file.text())?.sops
  if (alreadyEncrypted) {
    for (const [key, value] of Object.entries(values)) {
      // On stdin the value is in no process listing. `--value-stdin` is newer
      // than `sops set` itself, so only the caller that asks for it depends on it.
      const proc = opts.valueViaStdin
        ? Bun.spawnSync(['sops', 'set', '--value-stdin', secretsPath, `["${key}"]`], {
            cwd: projectRoot,
            env: process.env,
            stdin: new TextEncoder().encode(JSON.stringify(value)),
            stderr: 'pipe',
          })
        : Bun.spawnSync(['sops', 'set', secretsPath, `["${key}"]`, JSON.stringify(value)], {
            cwd: projectRoot,
            env: process.env,
            stderr: 'pipe',
          })
      if (proc.exitCode !== 0) {
        throw new Error(`sops set failed for ${key}: ${proc.stderr.toString()}`)
      }
    }
    return
  }

  // Missing (or plain, pre-sops) file: merge in memory, encrypt via stdin so
  // plaintext never touches the filesystem.
  const existing = exists ? (parseYaml(await file.text()) ?? {}) : {}
  const plaintext = stringifyYaml({ ...existing, ...values })
  const proc = Bun.spawnSync(
    [
      'sops',
      '--config',
      path.join(projectRoot, '.sops.yaml'),
      '--filename-override',
      secretsPath,
      '-e',
      '--input-type',
      'yaml',
      '--output-type',
      'yaml',
      '/dev/stdin',
    ],
    {
      cwd: projectRoot,
      env: process.env,
      stdin: new TextEncoder().encode(plaintext),
      stderr: 'pipe',
    },
  )
  if (proc.exitCode !== 0) {
    throw new Error(`sops encrypt failed: ${proc.stderr.toString()}`)
  }
  await Bun.write(secretsPath, proc.stdout)
}
