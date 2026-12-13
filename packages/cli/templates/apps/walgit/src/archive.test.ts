/**
 * The archive: one commit's tree as a `tar.gz`, read off the Cache.
 *
 * Real git against a real repository, as `compare.test.ts` does, because the
 * property under test is what `git archive` actually writes: no wrapper
 * folder, the commit's own tree and nothing else. The handler is asked through
 * `createHttpHandler`, the seam every gate lives behind, so the access matrix
 * and the bounds are asked of the code a deployment runs.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { capabilitiesFrom } from '../shared/capabilities'
import { BROWSE_PATH } from '../shared/protocol'
import { base64UrlEncode, mintScopedToken, type ScopedClaims } from '../shared/scoped-token'
import { archiveRev } from './browse'
import { git } from './git'
import {
  createHttpHandler,
  DEFAULT_MAX_ARCHIVE_BYTES,
  type BrowseReads,
  type HttpHandlerDeps,
} from './http'

let work = ''
let gitDir = ''
const oids: Record<string, string> = {}

function commit(message: string): string {
  git(['-C', work, 'add', '-A'])
  git([
    '-C',
    work,
    '-c',
    'user.email=walgit@example.test',
    '-c',
    'user.name=walgit',
    'commit',
    '--quiet',
    '-m',
    message,
  ])
  return git(['rev-parse', 'HEAD'], { gitDir }).stdout.trim()
}

const write = (name: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(work, name)), { recursive: true })
  fs.writeFileSync(path.join(work, name), content)
}

/** The entry names a gzipped tarball holds, as `tar` lists them. */
function entries(bytes: Uint8Array): string[] {
  const res = spawnSync('tar', ['-tzf', '-'], { input: bytes })
  if (res.status !== 0) throw new Error(`tar refused the archive: ${res.stderr}`)
  return res.stdout
    .toString('utf8')
    .split('\n')
    .filter((line) => line !== '')
    .toSorted()
}

/** One file's content out of a gzipped tarball. */
function extract(bytes: Uint8Array, name: string): string {
  const res = spawnSync('tar', ['-xzOf', '-', name], { input: bytes })
  if (res.status !== 0) throw new Error(`tar could not extract ${name}: ${res.stderr}`)
  return res.stdout.toString('utf8')
}

beforeAll(() => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'walgit-archive-'))
  gitDir = path.join(work, '.git')
  git(['init', '--quiet', '--initial-branch=main', work])
  write('README.md', 'first\n')
  write('src/app.ts', 'export const v = 1\n')
  oids.first = commit('first')
  write('README.md', 'second\n')
  write('public/index.html', '<h1>hi</h1>\n')
  oids.second = commit('second')
  git([
    '-C',
    work,
    '-c',
    'user.email=walgit@example.test',
    '-c',
    'user.name=walgit',
    'tag',
    '-a',
    '-m',
    'annotated',
    'v1',
    oids.first!,
  ])
  oids.tag = git(['rev-parse', 'v1'], { gitDir }).stdout.trim()
})

afterAll(() => fs.rmSync(work, { recursive: true, force: true }))

const LIMITS = { maxBytes: DEFAULT_MAX_ARCHIVE_BYTES, timeoutMs: 10_000 }

function archived(result: Awaited<ReturnType<typeof archiveRev>>) {
  if (result === null || typeof result === 'string') {
    throw new Error(`expected an archive, got ${result}`)
  }
  return result
}

describe('archiveRev', () => {
  test("is the commit's tree with no wrapper folder", async () => {
    const result = archived(await archiveRev(gitDir, oids.second!, LIMITS))
    expect(result.commit).toBe(oids.second!)
    const names = entries(result.bytes).filter((name) => !name.endsWith('/'))
    expect(names).toEqual(['README.md', 'public/index.html', 'src/app.ts'])
    expect(extract(result.bytes, 'README.md')).toBe('second\n')
  })

  test('an older commit archives as it was, not as the branch is now', async () => {
    const result = archived(await archiveRev(gitDir, oids.first!, LIMITS))
    expect(entries(result.bytes).filter((name) => !name.endsWith('/'))).toEqual([
      'README.md',
      'src/app.ts',
    ])
    expect(extract(result.bytes, 'README.md')).toBe('first\n')
  })

  test('an annotated tag is peeled to the commit it names', async () => {
    const result = archived(await archiveRev(gitDir, oids.tag!, LIMITS))
    expect(result.commit).toBe(oids.first!)
  })

  test('an oid the Cache does not hold is null', async () => {
    expect(await archiveRev(gitDir, 'f'.repeat(40), LIMITS)).toBeNull()
  })

  test('past the byte cap it is too large, never a cut-off tarball', async () => {
    expect(await archiveRev(gitDir, oids.second!, { maxBytes: 16, timeoutMs: 10_000 })).toBe(
      'too-large',
    )
  })
})

// ── At the front door ───────────────────────────────────────────────────────

const NOW_MS = Date.UTC(2026, 10, 11, 12, 0, 0)
const NOW = NOW_MS / 1000

const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
  'sign',
  'verify',
])) as CryptoKeyPair
const PUBLIC_KEY = base64UrlEncode(
  new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)),
)
const token = (over: Partial<ScopedClaims> = {}) =>
  mintScopedToken(pair.privateKey, {
    repo: 'alpha',
    mode: 'read',
    iat: NOW - 10,
    exp: NOW + 600,
    ...over,
  })

function reads(over: Partial<BrowseReads> = {}): BrowseReads {
  return {
    readIndex: async (repoId) =>
      repoId === 'nobody'
        ? null
        : {
            refs: {
              'refs/heads/main': oids.second!,
              'refs/tags/v1': oids.tag!,
            },
            lastPush: null,
          },
    listTree: async () => [],
    statBlob: async () => null,
    readBlob: async () => null,
    listCommits: async () => [],
    // The real reader, on the fixture, whatever repository was named.
    archive: (_repo, rev, limits) => archiveRev(gitDir, rev, limits),
    ...over,
  }
}

function deployment(
  opts: { public?: boolean; web?: boolean; overrides?: Partial<HttpHandlerDeps> } = {},
) {
  const created: string[] = []
  const handler = createHttpHandler({
    reposDir: '/srv/repos',
    tokens: opts.public === false ? ['admin-token'] : [],
    public: opts.public ?? true,
    capabilities: capabilitiesFrom(opts.web === false ? {} : { WALGIT_WEB: '1' }),
    scopedTokenKeys: PUBLIC_KEY,
    tokenNow: () => NOW_MS,
    ensureRepo: (repo) => {
      created.push(repo.repoId)
      return repo
    },
    runBackend: async () => new Response('backend ran'),
    browse: reads(),
    ...opts.overrides,
  })
  const ask = (query: string, init: { credential?: string; address?: string } = {}) =>
    handler(
      new Request(`https://walgit.test${BROWSE_PATH}${query}`, {
        headers: {
          ...(init.credential ? { authorization: `Bearer ${init.credential}` } : {}),
          ...(init.address ? { 'cf-connecting-ip': init.address } : {}),
        },
      }),
    )
  return { ask, created }
}

const ARCHIVE = () => `?repo=alpha&op=archive&ref=${oids.second!}`

describe('GET /_walgit/browse?op=archive', () => {
  test('answers a tar.gz of the commit, naming the commit it archived', async () => {
    const res = await deployment().ask(ARCHIVE())
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/gzip')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('x-walgit-commit')).toBe(oids.second!)
    const bytes = new Uint8Array(await res.arrayBuffer())
    expect(res.headers.get('content-length')).toBe(String(bytes.byteLength))
    expect(entries(bytes)).toContain('src/app.ts')
  })

  test('takes a branch or a tag the way every browse ref does, peeled', async () => {
    const { ask } = deployment()
    const byBranch = await ask('?repo=alpha&op=archive&ref=main')
    expect(byBranch.headers.get('x-walgit-commit')).toBe(oids.second!)
    const byTag = await ask('?repo=alpha&op=archive&ref=refs/tags/v1')
    expect(byTag.headers.get('x-walgit-commit')).toBe(oids.first!)
  })

  test('an archive that names no ref is a 400', async () => {
    expect((await deployment().ask('?repo=alpha&op=archive')).status).toBe(400)
  })

  test('an unknown ref is 404, and the Cache is never touched', async () => {
    const { ask, created } = deployment()
    expect((await ask('?repo=alpha&op=archive&ref=nope')).status).toBe(404)
    expect((await ask('?repo=alpha&op=archive&ref=HEAD~1')).status).toBe(404)
    expect(created).toEqual([])
  })

  test('a full oid the Cache does not hold is 404', async () => {
    expect((await deployment().ask(`?repo=alpha&op=archive&ref=${'f'.repeat(40)}`)).status).toBe(
      404,
    )
  })

  test('a name nobody has pushed to is 404, and nothing is created', async () => {
    const { ask, created } = deployment()
    expect((await ask(`?repo=nobody&op=archive&ref=${oids.second!}`)).status).toBe(404)
    expect(created).toEqual([])
  })

  test('past WALGIT_MAX_ARCHIVE_BYTES it is a 413 that says so', async () => {
    const { ask } = deployment({ overrides: { maxArchiveBytes: 16 } })
    const res = await ask(ARCHIVE())
    expect(res.status).toBe(413)
    expect(await res.text()).toContain('larger than 16 bytes')
  })

  test('an archive that runs out of time, or that git fails to build, is a retryable 503', async () => {
    for (const outcome of ['timed-out', 'failed'] as const) {
      const { ask } = deployment({
        overrides: { browse: reads({ archive: async () => outcome }) },
      })
      expect((await ask(ARCHIVE())).status).toBe(503)
    }
  })

  test('does not exist when WALGIT_WEB is off, like every browse read', async () => {
    expect((await deployment({ web: false }).ask(ARCHIVE())).status).toBe(404)
  })

  test('does not exist where no archive reader is wired', async () => {
    const { ask } = deployment({
      overrides: { browse: reads({ archive: undefined }) },
    })
    expect((await ask(ARCHIVE())).status).toBe(404)
  })
})

describe('who may archive', () => {
  test('a read or write token for the repository may', async () => {
    const { ask } = deployment({ public: false })
    for (const mode of ['read', 'write'] as const) {
      const res = await ask(ARCHIVE(), { credential: await token({ mode }) })
      expect(res.status).toBe(200)
    }
  })

  test("another repository's token is a 403", async () => {
    const { ask } = deployment({ public: false })
    const res = await ask(ARCHIVE(), { credential: await token({ repo: 'beta' }) })
    expect(res.status).toBe(403)
  })

  test('a token-gated deployment demands a credential; the admin token may', async () => {
    const { ask } = deployment({ public: false })
    expect((await ask(ARCHIVE())).status).toBe(401)
    expect((await ask(ARCHIVE(), { credential: 'admin-token' })).status).toBe(200)
  })
})

describe('archives are bounded in flight', () => {
  test('one source holds one slot; the next is a retryable 429, and the slot comes back', async () => {
    let finish: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      finish = resolve
    })
    let started = 0
    const { ask } = deployment({
      overrides: {
        browse: reads({
          archive: async (_repo, rev, limits) => {
            started += 1
            await held
            return archiveRev(gitDir, rev, limits)
          },
        }),
      },
    })

    const first = ask(ARCHIVE(), { address: '203.0.113.1' })
    await Bun.sleep(50)
    expect(started).toBe(1)
    const second = await ask(ARCHIVE(), { address: '203.0.113.1' })
    expect(second.status).toBe(429)
    expect(second.headers.get('retry-after')).toBe('5')

    // Another source still has room, up to the instance total of two.
    const other = ask(ARCHIVE(), { address: '203.0.113.2' })
    await Bun.sleep(50)
    expect(started).toBe(2)
    const third = await ask(ARCHIVE(), { address: '203.0.113.3' })
    expect(third.status).toBe(429)

    finish()
    expect((await first).status).toBe(200)
    expect((await other).status).toBe(200)
    expect((await ask(ARCHIVE(), { address: '203.0.113.1' })).status).toBe(200)
  })
})
