import { describe, expect, test } from 'bun:test'
import { realClock } from '../src/bridge'
import { startPush } from '../src/push'

/**
 * The bridge's REAL socket (Bun's WebSocket) against a server on this machine's loopback address, standing in for the space's door: that the service token's two headers reach the server on the upgrade request (the one
 * thing Access reads), that a nudge frame sent by the server ends the bridge's wait, that a ping is answered, that a refusal of the upgrade (an older space, a closed gate) leaves the bridge asking at its old pace, and that
 * stopping closes the socket. The space's own side (its object, its door, Access) is not here: that is the hand test.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('the real socket', () => {
  test('carries the token in Access’s two headers on the upgrade, hears a nudge, and closes when the bridge stops', async () => {
    const seen: { id: string | null; secret: string | null; path: string; origin: string | null }[] = []
    const frames: string[] = []
    let server: ReturnType<typeof Bun.serve> | undefined
    let sockets: { send(d: string): void }[] = []
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req, srv) {
        seen.push({
          id: req.headers.get('cf-access-client-id'),
          secret: req.headers.get('cf-access-client-secret'),
          path: new URL(req.url).pathname,
          // The door refuses a request whose Origin is not its own, so the bridge's socket must send none (the Go bridge is pinned to the same in door_push_test.go).
          origin: req.headers.get('origin'),
        })
        if (srv.upgrade(req, { data: {} })) return undefined
        return new Response('no', { status: 404 })
      },
      websocket: {
        open(ws) {
          sockets.push(ws)
        },
        message(_ws, data) {
          frames.push(String(data))
        },
        close() {
          sockets = []
        },
      },
    })
    const abort = new AbortController()
    try {
      const push = startPush({
        url: `ws://127.0.0.1:${server.port}/agent/telegram/api/socket`,
        headers: { 'cf-access-client-id': 'the-id', 'cf-access-client-secret': 'the-secret' },
        clock: realClock,
        log: () => {},
        signal: abort.signal,
        netMs: 60_000,
        pollMs: 60_000,
        pingMs: 200,
        pongWithinMs: 100,
        backoffMinMs: 50,
      })
      expect(await push.next(false)).toBe('reconnect')
      expect(seen).toEqual([{ id: 'the-id', secret: 'the-secret', path: '/agent/telegram/api/socket', origin: null }])
      expect(push.up()).toBe(true)

      const waiting = push.next(false)
      sockets[0]?.send(JSON.stringify({ t: 'nudge' }))
      expect(await waiting).toBe('nudge')

      // The server of this test answers no ping, so the bridge, after its ping goes unanswered, ends the line and connects again: a second upgrade.
      await sleep(900)
      expect(frames).toContain('ping')
      expect(seen.length).toBeGreaterThanOrEqual(2)
    } finally {
      abort.abort()
      server.stop(true)
    }
  })

  test('a space that refuses the upgrade (older, or the gate is shut) leaves the bridge asking every few seconds, and it keeps trying without ever throwing', async () => {
    let attempts = 0
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        attempts++
        return new Response('not here', { status: 404 })
      },
    })
    const abort = new AbortController()
    try {
      const push = startPush({
        url: `ws://127.0.0.1:${server.port}/agent/telegram/api/socket`,
        headers: {},
        clock: realClock,
        log: () => {},
        signal: abort.signal,
        netMs: 60_000,
        pollMs: 50,
        backoffMinMs: 20,
        backoffMaxMs: 40,
      })
      expect(await push.next(false)).toBe('poll')
      expect(push.up()).toBe(false)
      await sleep(200)
      expect(attempts).toBeGreaterThanOrEqual(2)
    } finally {
      abort.abort()
      server.stop(true)
    }
  })
})
