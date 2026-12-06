#!/usr/bin/env bun
// The inbox from a terminal, through the install's space host at /agent/inbox, Claude's door on the space. This is how a Claude session works the inbox:
// read the queue, a conversation or a contact, and prepare drafts for the owner.
// Run it by path from any repo, naming the install it works on (packages/workspace/scripts/project-env.ts):
//
//   SPACE_DECLARATION=/path/to/workspace.json bun /path/to/packages/inbox/scripts/inbox.ts queue drafts
//   bun .../inbox.ts draft @draft.json
//
// `inbox.ts` with no arguments prints every command. The logic is in cli.ts; this
// file only supplies the network, files and sops.
//
// Against the real app it decrypts exactly two keys from the install's
// secrets file, INBOX_ACCESS_CLIENT_ID and INBOX_ACCESS_CLIENT_SECRET, which are
// put there from the Access service token's creation (the secret is shown once).
// INBOX_URL names a local run instead (http://localhost:4660), which needs no install and no token.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'
import { createInstall } from '@space/workspace'
import { HOW_TO_NAME_THE_INSTALL, projectEnv, readDeclaration } from '../../workspace/scripts/project-env'
import { runCli } from './cli'
import { runWatch, type WatchSocket } from './watch'

// The space this script works is the one the environment names, never the invented install the package bundles: its agent door is the address unless INBOX_URL names another.
const project = projectEnv()
const doorUrl = project ? createInstall(readDeclaration(project)).agentDoor()?.url : undefined
const wantsHelp = process.argv.length <= 2
if (!wantsHelp && !process.env.INBOX_URL && !doorUrl) {
  console.error(
    project
      ? `${project.declaration} declares no door for Claude's script (agent).`
      : `${HOW_TO_NAME_THE_INSTALL} Or set INBOX_URL for a local run.`,
  )
  process.exit(2)
}

const env = { ...(doorUrl ? { INBOX_URL: doorUrl } : {}), ...process.env }
const sopsKey = (name: string): string => {
  if (!project) throw new Error(`${name} is not set. ${HOW_TO_NAME_THE_INSTALL}`)
  const out = Bun.spawnSync(['sops', '-d', '--extract', `["${name}"]`, project.secrets])
  if (out.exitCode !== 0) {
    throw new Error(
      `sops could not decrypt ${name} (${out.stderr.toString().trim()}). Set INBOX_ACCESS_CLIENT_ID and INBOX_ACCESS_CLIENT_SECRET, or add them to the install's secrets file.`,
    )
  }
  return out.stdout.toString().trim()
}

/** Write `text` to a file descriptor before returning, all of it, waiting out a pipe that is full (a non-blocking one answers EAGAIN): the watch keeps its number after the lines it covers, so a line must not be left in a buffer. */
function writeAll(fd: number, text: string): void {
  const bytes = Buffer.from(text)
  let at = 0
  while (at < bytes.length) {
    try {
      at += writeSync(fd, bytes, at)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
    }
  }
}

// `watch` holds a connection and prints a line at a time for as long as it runs (scripts/watch.ts), which a command that answers once and ends cannot: it is run here, apart from the others.
if (process.argv[2] === 'watch') {
  const stop = new AbortController()
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => stop.abort())
  const code = await runWatch(process.argv.slice(3), {
    fetch: (url, init) => fetch(url, init),
    env,
    sopsKey,
    // Bun's WebSocket takes the headers of the upgrade request as an option, which the browser's does not (so the token goes with it).
    connect: (url, headers) =>
      new (WebSocket as unknown as new (url: string, options: { headers: Record<string, string> }) => WatchSocket)(
        url,
        { headers },
      ),
    readState: (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null),
    writeState: (path, data) => {
      // Written beside and renamed over, so a stop in the middle never leaves half a number.
      mkdirSync(dirname(path), { recursive: true })
      const beside = `${path}.${process.pid}.tmp`
      writeFileSync(beside, data)
      renameSync(beside, path)
    },
    out: (line) => writeAll(1, `${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    signal: stop.signal,
  })
  process.exit(code)
}

const result = await runCli(process.argv.slice(2), {
  fetch: (url, init) => fetch(url, init),
  readInput: async (spec) =>
    spec === '-' ? Bun.stdin.text() : spec.startsWith('@') ? readFileSync(spec.slice(1), 'utf8') : spec,
  readBytes: async (path) => new Uint8Array(readFileSync(path)),
  env,
  sopsKey,
})
console.log(result.output)
process.exit(result.exitCode)
