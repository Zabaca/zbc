// Crossing the Durable Object boundary, once for any core: ONE method on the object, the core's methods by name, its refusals as data (Workers RPC would lose a RoomError's status). The Room, the Workspace and the
// phone each wrote this pair for themselves; a core written after them uses these two (the connected chats' does).

import { RoomError } from './room'

export type InvokeResult = { ok: true; value: unknown } | { ok: false; status: RoomError['status']; message: string }

/** Call `method` of `core` if the list names it, answering its value or its RoomError as data. A name the list does not hold is a 400. */
export function invokeMethod(core: object, methods: readonly string[], method: string, args: unknown[]): InvokeResult {
  if (!methods.includes(method)) return { ok: false, status: 400, message: 'unknown method' }
  try {
    const fn = (core as Record<string, (...a: unknown[]) => unknown>)[method] as (...a: unknown[]) => unknown
    return { ok: true, value: fn.apply(core, args) }
  } catch (err) {
    if (err instanceof RoomError) return { ok: false, status: err.status, message: err.message }
    throw err
  }
}

/** The caller's side: every method of the list as an async function that throws the RoomError a refusal carried. */
export function clientOf<M extends string>(methods: readonly M[], invoke: (method: M, args: unknown[]) => Promise<InvokeResult> | InvokeResult): Record<M, (...args: unknown[]) => Promise<unknown>> {
  const client = {} as Record<M, (...args: unknown[]) => Promise<unknown>>
  for (const method of methods) {
    client[method] = async (...args) => {
      const res = await invoke(method, args)
      if (!res.ok) throw new RoomError(res.status, res.message)
      return res.value
    }
  }
  return client
}
