import * as path from 'node:path'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import {
  activeBroker,
  brokerFor,
  decryptSopsDocument,
  ROOT_HELD_BY_BROKER,
  routeRootCallsToBroker,
  unwrapDataKey,
} from './key-broker'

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
    // A project with a Key Broker asks it for the file's data key and reads no
    // age key from this machine (ADR-0024). An age key named in the
    // environment still opens the file here.
    const broker = await activeBroker(envDir)
    if (broker) {
      return decryptSopsDocument(parsed, await unwrapDataKey(broker, parsed)) as Record<
        string,
        string
      >
    }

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
 * The secrets a run of modules sees: the file's, and the root token when the
 * project's broker holds it (`keyBroker.rootToken` names the secret). The file
 * then carries none. The modules read a placeholder under that name, and their
 * calls to Cloudflare that carry it are made by the broker
 * (`routeRootCallsToBroker`). A variable of that name in the environment is the
 * root itself and is used as it always was, and with an age key named in the
 * environment the broker is not asked at all: both are the way through when it
 * cannot answer.
 */
export async function loadRunSecrets(
  envDir: string,
  env: Record<string, string | undefined> = process.env,
): Promise<Record<string, string>> {
  const secrets = await loadSecrets(envDir)
  const name = (await brokerFor(envDir))?.rootToken
  if (name === undefined) return secrets
  if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error('keyBroker.rootToken in zbc.config.ts is the name of a secret')
  }
  const given = env[name]?.trim()
  if (given) return { ...secrets, [name]: given }
  const broker = await activeBroker(envDir, env)
  if (!broker) return secrets
  routeRootCallsToBroker(broker, env)
  return { ...secrets, [name]: ROOT_HELD_BY_BROKER }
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

  // `sops set` opens the file with a private key, which a project with a Key
  // Broker does not hold. Encrypting needs only the recipients in .sops.yaml,
  // so the file is read through the broker and written whole. Every value's
  // ciphertext changes, and so does the data key.
  if (alreadyEncrypted && (await activeBroker(envDir))) {
    const merged = { ...(await loadSecrets(envDir)), ...values }
    await encryptToFile(projectRoot, secretsPath, stringifyYaml(merged))
    return
  }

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
  await encryptToFile(projectRoot, secretsPath, stringifyYaml({ ...existing, ...values }))
}

/**
 * Encrypt a whole YAML document to `secretsPath` with the recipients
 * .sops.yaml names for it. The plaintext goes to sops on stdin and is never
 * on disk. Needs no private key.
 */
export async function encryptToFile(
  projectRoot: string,
  secretsPath: string,
  plaintext: string,
): Promise<void> {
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
