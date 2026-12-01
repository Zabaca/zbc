/**
 * Builds the bridge into the few files a pod runs, as the data of a ConfigMap. An install that runs
 * the bridge in a cluster puts it in `binaryData`, so the cluster never holds the install's repository,
 * a token to fetch it, an image build or a registry: an init container gunzips the files into an emptyDir.
 * The raw build is over a ConfigMap's 1 MiB limit; gzipped it is about 0.4 MB.
 *
 * Deterministic on purpose: the files are built from the package directory with relative paths,
 * sorted, and gzipped without a timestamp (node's zlib writes a zero mtime), so two applies of the
 * same source render the same data. Data that changed on every apply would restart the pod every time.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const PACKAGE = fileURLToPath(new URL('..', import.meta.url))

export interface BundledFile {
  name: string
  content: Buffer
}

/** Builds `src/main.ts` and `src/probe.ts` (sharing one chunk) and returns the files, sorted by name. */
export function buildBridge(): BundledFile[] {
  const out = mkdtempSync(join(tmpdir(), 'telegram-bridge-'))
  try {
    const built = Bun.spawnSync(['bun', 'build', 'src/main.ts', 'src/probe.ts', '--target=bun', '--splitting', '--outdir', out], { cwd: PACKAGE })
    if (built.exitCode !== 0) throw new Error(`bun build failed: ${built.stderr.toString().trim()}`)
    return readdirSync(out)
      .sort()
      .map((name) => ({ name, content: readFileSync(join(out, name)) }))
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
}

/** Where the init container writes the files and the bridge runs from. The pod spec and the probe's instructions name it. */
export const POD_DIR = '/app'

export interface ConfigMapData {
  /** Each built file, gzipped, under the name `<file>.gz`, base64 encoded as a ConfigMap's `binaryData` is. */
  binaryData: Record<string, string>
  /** A hash of that data, for the pod template, so changed code restarts the pod and unchanged code does not. */
  sha: string
}

/** The ConfigMap data for `files` (default: a fresh build). */
export function configMapData(files: BundledFile[] = buildBridge()): ConfigMapData {
  const binaryData: Record<string, string> = {}
  for (const f of files) {
    if (!/^[\w.-]+$/.test(f.name)) throw new Error(`unexpected bundle file name ${f.name}`)
    binaryData[`${f.name}.gz`] = gzipSync(f.content, { level: 9 }).toString('base64')
  }
  const hash = new Bun.CryptoHasher('sha256')
  for (const [name, data] of Object.entries(binaryData)) hash.update(`${name}\n${data}\n`)
  return { binaryData, sha: hash.digest('hex') }
}

let memo: ConfigMapData | undefined

/** The data of the bridge's ConfigMap, built once per process. */
export function bridgeConfigMapData(): ConfigMapData {
  return (memo ??= configMapData())
}
