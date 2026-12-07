import * as path from 'node:path'

export interface KeyBrokerConfig {
  /** Where the project's Key Broker answers, e.g. `https://keys.example.com`. */
  url: string
  /** The audience a GitHub Actions token is minted for. Default: the URL's origin. */
  audience?: string
  /** The secret whose holder is the broker: calls made with it are made there. */
  rootToken?: string
}

interface ZbcConfig {
  project: string
  environments: string[]
  keyBroker?: KeyBrokerConfig
}

export async function loadConfig(projectRoot: string): Promise<ZbcConfig> {
  const configPath = path.join(projectRoot, 'zbc.config.ts')
  const mod = await import(configPath)
  return mod.default as ZbcConfig
}
