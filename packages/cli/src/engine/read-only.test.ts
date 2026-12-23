import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type * as FsModule from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import { collectingRefusals, holdReadOnly, installReadOnly } from './read-only'

// The builtins as `require` gives them once wrapped. A name imported at the top
// of this file was bound before that; `commands/plan.test.ts` covers the named
// imports of an instance file, in a process of its own.
installReadOnly()
const fs = require('node:fs') as typeof FsModule
const childProcess = require('node:child_process') as typeof import('node:child_process')

const REFUSED = /zbc plan writes nothing/
const realFetch = globalThis.fetch

let dir: string
let release: () => void
let sent: string[]

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zbc-read-only-'))
  fs.writeFileSync(path.join(dir, 'there'), 'as it was')
  sent = []
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    sent.push(`${init?.method ?? input?.method ?? 'GET'} ${input?.url ?? input}`)
    return new Response('{}')
  }) as typeof fetch
  release = holdReadOnly()
})

afterEach(() => {
  release()
  globalThis.fetch = realFetch
  fs.rmSync(dir, { recursive: true, force: true })
})

const unchanged = () => {
  expect(fs.readdirSync(dir)).toEqual(['there'])
  expect(fs.readFileSync(path.join(dir, 'there'), 'utf8')).toBe('as it was')
}

describe('under a hold', () => {
  test('fetch sends GET and HEAD and nothing else', async () => {
    await fetch('https://api.example.com/a')
    await fetch('https://api.example.com/a', { method: 'head' })
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      await expect(fetch('https://api.example.com/a', { method })).rejects.toThrow(REFUSED)
    }
    await expect(
      fetch(new Request('https://api.example.com/b', { method: 'POST', body: 'x' })),
    ).rejects.toThrow(REFUSED)
    expect(sent).toEqual(['GET https://api.example.com/a', 'head https://api.example.com/a'])
  })

  test("one POST is a read: D1's ledger, matched whole", async () => {
    const url = 'https://api.cloudflare.com/client/v4/accounts/a/d1/database/d/query'
    const ledger = JSON.stringify({ sql: 'SELECT name FROM d1_migrations ORDER BY id' })
    await fetch(url, { method: 'POST', body: ledger })
    for (const [target, body] of [
      [url, JSON.stringify({ sql: 'DELETE FROM d1_migrations' })],
      [url, JSON.stringify({ sql: 'SELECT name FROM d1_migrations ORDER BY id; DROP TABLE t' })],
      [url.replace('api.cloudflare.com', 'api.example.com'), ledger],
      [url.replace('/query', '/import'), ledger],
      [`${url}?also=1`, ledger],
    ] as const) {
      await expect(fetch(target, { method: 'POST', body })).rejects.toThrow(REFUSED)
    }
    await expect(fetch(url, { method: 'PUT', body: ledger })).rejects.toThrow(REFUSED)
    expect(sent).toEqual([`POST ${url}`])
  })

  test('a refusal names the request without its query', async () => {
    const { refused } = await collectingRefusals(() =>
      fetch('https://api.example.com/a?key=abcdef', { method: 'POST' }),
    )
    expect(refused).toEqual(['POST https://api.example.com/a'])
  })

  test('no process starts', async () => {
    const file = path.join(dir, 'ran')
    expect(() => childProcess.spawnSync('touch', [file])).toThrow(REFUSED)
    expect(() => childProcess.execSync(`touch ${file}`)).toThrow(REFUSED)
    expect(() => childProcess.execFileSync('touch', [file])).toThrow(REFUSED)
    expect(() => childProcess.spawn('touch', [file])).toThrow(REFUSED)
    expect(() => childProcess.exec(`touch ${file}`)).toThrow(REFUSED)
    expect(() => promisify(childProcess.exec)(`touch ${file}`)).toThrow(REFUSED)
    expect(() => Bun.spawn(['touch', file])).toThrow(REFUSED)
    expect(() => Bun.spawnSync(['touch', file])).toThrow(REFUSED)
    expect(() => Bun.$`touch ${file}`).toThrow(REFUSED)
    unchanged()
  })

  test('no file is written, and files are still read', async () => {
    const file = path.join(dir, 'new')
    const there = path.join(dir, 'there')
    const attempts: Array<() => unknown> = [
      () => fs.writeFileSync(file, 'x'),
      () => fs.appendFileSync(there, 'x'),
      () => fs.rmSync(there),
      () => fs.unlinkSync(there),
      () => fs.renameSync(there, file),
      () => fs.mkdirSync(file),
      () => fs.createWriteStream(file),
      () => fs.openSync(file, 'w'),
      () => fs.promises.writeFile(file, 'x'),
      () => Bun.write(file, 'x'),
      () => Bun.file(file).writer(),
      () => Bun.file(there).delete(),
    ]
    for (const attempt of attempts) expect(attempt).toThrow(REFUSED)
    expect(await Bun.file(there).text()).toBe('as it was')
    expect(fs.readFileSync(there, 'utf8')).toBe('as it was')
    fs.closeSync(fs.openSync(there, 'r'))
    unchanged()
  })

  test('nothing is sent or opened by the other ways out', async () => {
    const http = require('node:http') as typeof import('node:http')
    const net = require('node:net') as typeof import('node:net')
    const undici = require('undici')
    const url = 'http://127.0.0.1:9/'
    const attempts: Array<() => unknown> = [
      () => undici.fetch(url, { method: 'DELETE' }),
      () => undici.request(url, { method: 'DELETE' }),
      () => new undici.Client(url),
      () => http.get(url, { method: 'POST' }),
      () => new http.ClientRequest({ host: '127.0.0.1', port: 9, method: 'POST' }),
      () => new net.Socket().connect(9, '127.0.0.1'),
      () => require('node:http2').connect(url),
      () => require('node:dgram').createSocket('udp4'),
      () => new (require('node:worker_threads').Worker)('1', { eval: true }),
      () => new (childProcess as any).ChildProcess().spawn({ file: 'true', args: ['true'] }),
      () => new (fs as any).WriteStream(path.join(dir, 'new')),
      () => Bun.build({ entrypoints: [path.join(dir, 'there')], outdir: path.join(dir, 'out') }),
      () => new (require('bun:sqlite').Database)(path.join(dir, 'db')),
      () => new (Bun as any).SQL('postgres://u@127.0.0.1:9/d'),
      () => (Bun as any).sql`select 1`,
      () => (Bun as any).s3.write('a', 'b'),
      () => (Bun as any).redis.set('a', 'b'),
      () => Bun.secrets.set({ service: 'zbc-test', name: 'a', value: 'b' }),
      () => (Bun as any).mmap(path.join(dir, 'there')),
      () => Bun.stdout.writer(),
      () => fs.writeSync(1, 'x'),
    ]
    for (const attempt of attempts) expect(attempt).toThrow(REFUSED)
    unchanged()
  })

  test('nothing is written through what a guarded thing hands out', async () => {
    const there = path.join(dir, 'there')
    const shell = Bun.$ as any
    const attempts: Array<() => unknown> = [
      () => new shell.Shell(),
      () => shell.nothrow()`touch ${path.join(dir, 'new')}`,
      () => (Bun.file(there).slice(0, 1) as any).writer(),
      () => (Bun.file(there).slice(0, 1) as any).write('x'),
    ]
    for (const attempt of attempts) expect(attempt).toThrow(REFUSED)

    const handle = await fs.promises.open(there, 'r')
    const before = fs.statSync(there)
    for (const attempt of [
      () => handle.chmod(0o777),
      () => handle.chown(before.uid, before.gid),
      () => handle.utimes(1, 1),
    ]) {
      expect(attempt).toThrow(REFUSED)
    }
    expect(await handle.readFile('utf8')).toBe('as it was')
    await handle.close()
    expect(fs.statSync(there).mode).toBe(before.mode)
    unchanged()
  })

  test('the shell keeps its classes and chains outside a hold', async () => {
    release()
    // The default is global, and an earlier test turns it off.
    Bun.$.throws(true)
    const failed = await Bun.$`exit 3`.quiet().catch((error: unknown) => error)
    expect(failed instanceof Bun.$.ShellError).toBe(true)
    expect(Bun.$`true`.quiet() instanceof Bun.$.ShellPromise).toBe(true)
    expect(Bun.$.nothrow()).toBe(Bun.$)
    expect((await Bun.$`exit 3`.quiet()).exitCode).toBe(3)
    Bun.$.throws(true)
  })

  test('the packages Bun answers itself send and open nothing', async () => {
    release()
    const reached: string[] = []
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        reached.push(request.method)
        return new Response('{}')
      },
    })
    const url = `http://127.0.0.1:${server.port}/`
    const socket = `ws://127.0.0.1:${server.port}/`
    // Imported as a module would be, after the guard is on.
    const imported: any[] = []
    for (const name of ['node-fetch', 'isomorphic-fetch']) {
      const module: any = await import(name)
      imported.push(module.default, module.fetch, require(name))
    }
    const ws: any = await import('ws' as string)
    release = holdReadOnly()

    for (const send of imported) {
      expect(() => send(url, { method: 'POST' })).toThrow(REFUSED)
    }
    for (const open of [ws.default, ws.WebSocket, require('ws')]) {
      expect(() => new open(socket)).toThrow(REFUSED)
    }
    expect(() => new ws.WebSocketServer({ port: 0 })).toThrow(REFUSED)
    expect(reached).toEqual([])

    // Not pooled: a later server given the same port would not be the one asked.
    for (const send of imported) await send(url, { headers: { connection: 'close' } })
    expect(reached).toEqual(imported.map(() => 'GET'))
    await server.stop(true)
  })

  test('git is let through for the merged check’s own reads and no others', () => {
    const quiet = ['-c', 'core.fsmonitor=false']
    const sha = 'a'.repeat(40)
    const reads = [
      ['rev-parse', '--show-toplevel'],
      ['remote'],
      ['ls-remote', '--symref', 'origin', 'HEAD'],
      ['ls-remote', '--symref', 'origin', 'refs/heads/main'],
      ['cat-file', '-e', `${sha}^{commit}`],
      ['ls-tree', '-r', '-z', sha],
      ['ls-tree', '-r', '-z', sha, '--', 'db/'],
      ['hash-object', '--', 'there'],
    ]
    for (const read of reads) {
      expect(() => childProcess.spawnSync('git', [...quiet, ...read], { cwd: dir })).not.toThrow()
    }

    const others: string[][] = [
      ['remote'],
      ['-c', 'core.fsmonitor=touch new', 'remote'],
      [...quiet, 'fetch', 'origin'],
      [...quiet, 'remote', 'add', 'a', 'b'],
      [...quiet, 'rev-parse', '--show-toplevel', '--output=new'],
      [...quiet, 'ls-remote', '--symref', '--upload-pack=touch new', 'origin', 'HEAD'],
      [...quiet, 'ls-remote', '--symref', 'ext::sh -c x', 'HEAD'],
      [...quiet, 'cat-file', '-e', 'HEAD'],
      [...quiet, 'ls-tree', '-r', '-z', sha, '--output=new'],
      [...quiet, 'hash-object', '-w', '--', 'there'],
      [...quiet, 'hash-object', 'there'],
    ]
    for (const args of others) {
      expect(() => childProcess.spawnSync('git', args, { cwd: dir })).toThrow(REFUSED)
    }
    expect(() => childProcess.spawnSync('git', [...quiet, 'remote'], { shell: true })).toThrow(
      REFUSED,
    )
    expect(() => childProcess.spawnSync(path.join(dir, 'git'), [...quiet, 'remote'])).toThrow(
      REFUSED,
    )
    expect(() => childProcess.execFileSync('git', [...quiet, 'remote'])).toThrow(REFUSED)
    unchanged()
  })

  test('nothing ends the run', () => {
    expect(() => process.exit(0)).toThrow(REFUSED)
    expect(() => process.abort()).toThrow(REFUSED)
  })

  test('a refusal the caller swallowed is still recorded', async () => {
    const { refused, result, error } = await collectingRefusals(async () => {
      try {
        fs.writeFileSync(path.join(dir, 'new'), 'x')
      } catch {}
      return 'nothing to do'
    })
    expect(result).toBe('nothing to do')
    expect(error).toBeUndefined()
    expect(refused).toEqual(['writing a file (fs.writeFileSync)'])
  })

  test('released, everything works again', async () => {
    release()
    fs.writeFileSync(path.join(dir, 'new'), 'x')
    await fetch('https://api.example.com/a', { method: 'POST' })
    expect(sent).toEqual(['POST https://api.example.com/a'])
  })
})
