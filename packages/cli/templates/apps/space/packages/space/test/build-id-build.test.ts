// A real build, with no SPACE_BUILD_ID set (nothing sets it in a deploy), carries ONE id in the page and in the Worker.
//
// Vite resolves the config again for each build environment, so an id made fresh at each resolution is a different one in the page and in the Worker, and every page then finds itself old
// and refuses every write (src/build-id.ts). The config pins the id once per process (vite.config.ts); this builds the invented install and reads both bundles for the id it wrote beside the page. It runs the whole `build` script (the guest bundles too), because a build of the page alone empties the folder the built-Worker tests read.
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NORTHFIELD_DECLARATION_FILE } from '../build-install'

const root = fileURLToPath(new URL('..', import.meta.url))
const dist = join(root, 'dist')

const bundlesIn = (dir: string): string =>
  readdirSync(dir)
    .filter((f) => f.endsWith('.js'))
    .map((f) => readFileSync(join(dir, f), 'utf8'))
    .join('\n')

describe('the build writes one id', () => {
  test('built with no SPACE_BUILD_ID, the page, the Worker and the file beside the page all carry the same one', async () => {
    const env = { ...process.env, SPACE_DECLARATION: NORTHFIELD_DECLARATION_FILE }
    delete (env as { SPACE_BUILD_ID?: string }).SPACE_BUILD_ID
    const built = Bun.spawn(['bun', 'run', 'build'], { cwd: root, env, stdout: 'pipe', stderr: 'pipe' })
    const code = await built.exited
    expect([code, code === 0 ? '' : await new Response(built.stderr).text()]).toEqual([0, ''])

    const id = readFileSync(join(dist, 'client', 'build-id.txt'), 'utf8').trim()
    expect(id).toMatch(/^[0-9a-z]{6,}$/)
    const quoted = `"${id}"`
    const page = bundlesIn(join(dist, 'client', 'assets'))
    const worker = bundlesIn(join(dist, 'space', 'assets'))
    expect([id, 'the page', page.includes(quoted)]).toEqual([id, 'the page', true])
    expect([id, 'the Worker', worker.includes(quoted)]).toEqual([id, 'the Worker', true])
  }, 240_000)
})
