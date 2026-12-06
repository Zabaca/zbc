import { type LiveBinding, type LiveMachine, MACHINE_SOCKET_PATH, openMachineSocket } from '@space/workspace'
import type { Hono } from 'hono'

/**
 * A bridge's one held connection (the space's ADR 0019, amended), the same route on each bridge's door: handed to the company's live object as that bridge's, which then nudges it when work is owed. It carries no
 * data and no call: the bridge asks for its work as it always did. Only the token the door's checks admitted reaches here (the caller's `named` names it again), and for a fixed hour (the live object closes it, and the
 * bridge connects again with its token), not for as long as the token's assertion lasts: a service token's assertion is minted per request and ends seconds later. 426 without an upgrade, 401 unnamed, 503 with no
 * `LIVE` binding (the bridge then asks every few seconds as it always did).
 */
export function serveMachineSocket<E extends { LIVE?: LiveBinding }>(
  app: Hono<{ Bindings: E }>,
  machine: LiveMachine,
  named: (req: Request) => unknown,
): void {
  app.get(MACHINE_SOCKET_PATH, (c) => {
    if (c.req.header('upgrade')?.toLowerCase() !== 'websocket')
      return c.json({ error: 'A socket upgrade is needed.' }, 426)
    if (named(c.req.raw) === null) return c.json({ error: 'Present the service token.' }, 401)
    if (!c.env.LIVE) return c.json({ error: 'Live updates are not connected to the space.' }, 503)
    return openMachineSocket(c.env.LIVE, machine, c.req.url)
  })
}
