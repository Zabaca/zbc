import { existsSync } from 'node:fs'
import * as path from 'node:path'
import type { ModuleInstance } from '../../templates/infra/src/types'

function isModuleInstance(value: unknown): value is ModuleInstance {
  return (
    typeof value === 'object' &&
    value !== null &&
    'name' in value &&
    'moduleName' in value &&
    '_definition' in value &&
    'imports' in value
  )
}

async function load(
  envDir: string,
  onFailure: (file: string, error: unknown) => void,
): Promise<ModuleInstance[]> {
  // A directory that isn't there is a real, ordinary state: an environment
  // named in zbc.config.ts before anyone added an instance to it — and the
  // ENOENT it used to raise named the path inside a stack trace from `native:1`,
  // which reads like a bug in the CLI rather than a missing directory.
  if (!existsSync(envDir)) {
    throw new Error(`Environment directory ${envDir} does not exist: nothing to discover`)
  }

  const glob = new Bun.Glob('*.ts')
  const files = Array.from(glob.scanSync({ cwd: envDir }))
  const instances: ModuleInstance[] = []

  for (const file of files) {
    try {
      const mod = await import(path.resolve(envDir, file))
      const instance = mod.default

      if (!isModuleInstance(instance)) {
        throw new Error(`${file} does not export a valid module instance as its default export`)
      }

      instances.push(instance)
    } catch (error) {
      onFailure(file, error)
    }
  }

  return instances
}

/** Every instance of the environment. The first file that fails to load ends it. */
export async function discoverInstances(envDir: string): Promise<ModuleInstance[]> {
  return load(envDir, (_file, error) => {
    throw error
  })
}

/**
 * Every instance that loads, and every file that does not. A file that imports
 * a failed one fails with it, so what loads has all its imports.
 */
export async function discoverEach(envDir: string) {
  const failed: { file: string; error: unknown }[] = []
  const instances = await load(envDir, (file, error) => void failed.push({ file, error }))
  return { instances, failed: failed.toSorted((a, b) => a.file.localeCompare(b.file)) }
}
