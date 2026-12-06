// The shell's side of live updates (the space's ADR 0019): the ONE connection per tab, and the hook a screen uses to be told that a part it draws moved.
//
// `LiveProvider` is mounted once, by the page (App.tsx), above every tab, so a person who changes tab keeps the same connection. It opens the socket, routes what it hears to the screens (live.ts `LiveHub`) and decides
// when the page reads everything again (live.ts `LiveShell`: a connection that came back, a page shown again after being away, the net). A screen reads when it opens and when it is told, and has no timer and no
// focus listener of its own. A screen that is not under a provider (a test that draws one screen alone) is told nothing.

import { type ReactNode, createContext, useContext, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import type { LivePart } from '@space/workspace'
import { type LiveEvent, LiveHub, type LiveStatus, browserShell } from './live'
import { useOnRefresh } from './notify'

/** Exported so a test can give a screen a hub of its own (test/refresh.test.tsx); the page uses `LiveProvider`. */
export const LiveContext = createContext<LiveHub | null>(null)

export function LiveProvider({ children }: { children: ReactNode }) {
  const hub = useMemo(
    () =>
      new LiveHub({
        setTimer: (fn, ms) => setTimeout(fn, ms),
        clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
        // A tab out of sight is not read for what it is told; it reads once, when it is shown again (live.ts `LiveHub`).
        hidden: () => document.visibilityState !== 'visible',
      }),
    [],
  )
  useEffect(() => {
    const shell = browserShell(hub)
    const visibility = () => shell.visibility()
    const online = () => shell.online()
    shell.start()
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('online', online)
    return () => {
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('online', online)
      shell.stop()
    }
  }, [hub])
  return <LiveContext.Provider value={hub}>{children}</LiveContext.Provider>
}

/**
 * Be called when a part this screen draws moves, or when everything may have (`event.part` is null: the connection came back, the page was away for long, the net). `onEvent` says what to read again: the screen reads
 * what it is showing for the part, and its open conversation only if `readsOpen(event, openKey)` (live.ts) is true. Every screen that draws a part says so here; none opens a socket or keeps a timer of its own.
 */
export function useLive(parts: readonly LivePart[], onEvent: (event: LiveEvent) => void): void {
  const hub = useContext(LiveContext)
  const latest = useRef(onEvent)
  latest.current = onEvent
  const key = parts.join(',')
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` is the parts, by value.
  useEffect(() => (hub ? hub.subscribe(parts, (e) => latest.current(e)) : undefined), [hub, key])
}

/**
 * What a screen that reads ONE thing does to stay fresh, in one call: `reload` when a part it draws moves or everything may have, and when a notification was kept quiet because this page shows it. A screen whose
 * reads are not one (the lists, which also read their open conversation) calls `useLive` and `useOnRefresh` itself.
 */
export function useFresh(parts: readonly LivePart[], reload: () => void): void {
  useLive(parts, () => reload())
  useOnRefresh(reload)
}

/** Whether the connection is up, for a screen that says so. 'off' where there is no provider. */
export function useLiveStatus(): LiveStatus {
  const hub = useContext(LiveContext)
  return useSyncExternalStore(
    (listener) => (hub ? hub.onStatus(listener) : () => {}),
    () => hub?.status ?? 'off',
    () => 'off',
  )
}
