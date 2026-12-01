// The picture viewer: a picture in a conversation opened over the page, fitted to the screen, with pinch, wheel and double-tap zoom, a Save, and a Close.
// It never leaves the page: the installed app on a phone has no address bar to come back from, so a picture opened in a new tab took the person out of the app and Back then closed it.
//
// ── BACK CLOSES THE VIEWER ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
// Opening pushes ONE history entry (same address, a mark in its state), so the phone's Back pops that entry and shuts the viewer and the person is still in the conversation.
// The entry is the viewer's to take back: closing any other way (Close, a tap beside the picture, Escape) pops it with `history.back()`, so no entry is left that the next Back
// would spend doing nothing. The mark is how the two are told apart: a `popstate` that leaves the mark behind is Back, and one that does not (the page's own Shell dispatches
// one when it rewrites the address) is not ours.
//
// Two ways an entry could be left behind are closed. The page moving to another place while the viewer is open (a tap on a notification) REPLACES the viewer's entry with the new place
// (`moveTo`) and the viewer, seeing its mark gone, closes without a Back of its own. And an entry that outlives its viewer (a reload with the viewer open keeps the entry and its state; a
// Forward onto one) is stepped back over (`skipStaleViewerEntries`), so no Back is spent on it.
import { type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { type Box, FIT, MOST_SCALE, type Touch, type View, fitted, midway, scaleAfterWheel, settle, spread, toggle, zoomAbout } from './picture-zoom'

const MARK = 'spacePictureViewer'
let opened = 0
/** The mark of the entry the open viewer owns, if one is open: an entry with a mark that is not this one has no viewer to show for it. */
let owned: string | null = null

/** The mark a history entry's state carries, if it is a viewer's. */
const markOf = (state: unknown): string | null => (typeof state === 'object' && state !== null && typeof (state as Record<string, unknown>)[MARK] === 'string' ? ((state as Record<string, unknown>)[MARK] as string) : null)

/**
 * Go to a place in the page: a new entry, except when the entry on top is an open viewer's, which the place takes over (replaced, not pushed on), so Back from the place does not land on the
 * viewer's. The viewer hears the entry's mark go and closes. The page's own `go` is this and its state.
 */
export function moveTo(path: string): void {
  if (owned !== null && markOf(window.history.state) === owned) {
    window.history.replaceState(null, '', path)
    window.dispatchEvent(new PopStateEvent('popstate'))
  } else window.history.pushState(null, '', path)
}

/**
 * Called once as the page starts: an entry that carries a viewer's mark with no viewer open is one the viewer left behind (the page was reloaded with it open, which keeps the entry and
 * its state; or Forward went onto one), so the page steps back over it, now and whenever a Back or Forward lands on one.
 */
export function skipStaleViewerEntries(): () => void {
  const skip = () => {
    if (markOf(window.history.state) !== null && owned === null) window.history.back()
  }
  skip()
  window.addEventListener('popstate', skip)
  return () => window.removeEventListener('popstate', skip)
}

/**
 * Whether the viewer is open, and the three things a picture's thumbnail does with it. `show` opens it and pushes its history entry; `hide` closes it and takes that entry back; Back (a `popstate` that
 * leaves the entry) closes it by itself. `opener` goes on the thumbnail's button, which has the focus again once the viewer shuts.
 */
function usePictureViewer() {
  const [open, setOpen] = useState(false)
  // The mark of the entry this viewer pushed while it is still there to take back; null once it has been popped or taken back.
  const entry = useRef<string | null>(null)
  const opener = useRef<HTMLButtonElement>(null)
  const wasOpen = useRef(false)

  const takeBack = useCallback(() => {
    const mine = entry.current
    if (mine === null) return
    entry.current = null
    owned = null
    // Only the entry on top is ours to pop; one the page pushed on top since (a move to another place) is left where it is.
    if (markOf(window.history.state) === mine) window.history.back()
  }, [])

  const show = useCallback(() => {
    if (entry.current !== null) return
    opened += 1
    entry.current = `${opened}`
    owned = entry.current
    window.history.pushState({ [MARK]: entry.current }, '')
    setOpen(true)
  }, [])

  const hide = useCallback(() => {
    takeBack()
    setOpen(false)
  }, [takeBack])

  useEffect(() => {
    if (!open) return
    const onPop = () => {
      const mine = entry.current
      if (mine === null || markOf(window.history.state) === mine) return
      entry.current = null
      owned = null
      setOpen(false)
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [open])

  // A thumbnail that goes while its viewer is open (the conversation moved on) takes the entry back with it.
  useEffect(() => takeBack, [takeBack])

  useEffect(() => {
    if (!open && wasOpen.current) opener.current?.focus()
    wasOpen.current = open
  }, [open])

  return { open, show, hide, opener }
}

/** The pictures' own button and, while it is open, the viewer: what a picture in a conversation draws. `children` is the thumbnail. */
export function PictureButton({ label, src, saveHref, name, children, className }: { label: string; src: string; saveHref: string; name: string; children: ReactNode; className?: string }) {
  const viewer = usePictureViewer()
  return (
    <>
      <button ref={viewer.opener} type="button" className={className} aria-label={label} title={label} aria-haspopup="dialog" onClick={viewer.show} data-testid="picture-open">
        {children}
      </button>
      {viewer.open && <PictureViewer src={src} saveHref={saveHref} name={name} onClose={viewer.hide} />}
    </>
  )
}

const KEY_STEP = 1.5
/** Fingers or a pointer moving less than this are a tap; more is a drag. */
const TAP_SLOP = 8
const DOUBLE_TAP_MS = 350
const DOUBLE_TAP_REACH = 30

/** The picture over the whole screen. Presentational: the history belongs to `usePictureViewer`; `onClose` is what every way of closing calls. */
function PictureViewer({ src, saveHref, name, onClose }: { src: string; saveHref: string; name: string; onClose(): void }) {
  const dialog = useRef<HTMLDivElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const img = useRef<HTMLImageElement>(null)
  const [view, setView] = useState<View>(FIT)
  const now = useRef<View>(FIT)
  const [failed, setFailed] = useState(false)
  // The size the picture takes fitted in the screen, once its own size is known (until then the stylesheet's own fit); the box a tap is on the picture in and a drag is kept inside.
  const [size, setSize] = useState<Box | null>(null)
  const set = useCallback((v: View) => {
    now.current = v
    setView(v)
  }, [])

  /** The screen's size, where its centre is on the page, and the size the picture takes fitted in it. */
  const measure = useCallback((): { stage: Box; picture: Box; cx: number; cy: number } | null => {
    const s = stage.current
    if (!s) return null
    const rect = s.getBoundingClientRect()
    const box = { width: rect.width, height: rect.height }
    const natural = { width: img.current?.naturalWidth ?? 0, height: img.current?.naturalHeight ?? 0 }
    return { stage: box, picture: fitted(natural, box), cx: rect.left + rect.width / 2, cy: rect.top + rect.height / 2 }
  }, [])
  const keep = useCallback(
    (v: View): View => {
      const m = measure()
      return m ? settle(v, m.picture, m.stage) : v
    },
    [measure],
  )
  const centred = useCallback(
    (p: { clientX: number; clientY: number }): Touch => {
      const m = measure()
      return m ? { x: p.clientX - m.cx, y: p.clientY - m.cy } : { x: 0, y: 0 }
    },
    [measure],
  )

  const refit = useCallback(() => {
    const m = measure()
    if (m && (img.current?.naturalWidth ?? 0) > 0) setSize(m.picture)
    set(keep(now.current))
  }, [measure, keep, set])

  // The viewer takes the focus when it opens, so the keys and a screen reader are in it and not behind it.
  useEffect(() => {
    dialog.current?.focus()
  }, [])

  // The keys: Escape closes (and is not the page's); + - 0 zoom; Tab stays between the two buttons.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        e.preventDefault()
        onClose()
        return
      }
      if (e.key === '+' || e.key === '=') set(keep(zoomAbout(now.current, now.current.scale * KEY_STEP, { x: 0, y: 0 })))
      else if (e.key === '-' || e.key === '_') set(keep(zoomAbout(now.current, now.current.scale / KEY_STEP, { x: 0, y: 0 })))
      else if (e.key === '0') set(FIT)
      else if (e.key === 'Tab') {
        const stops = [...(dialog.current?.querySelectorAll<HTMLElement>('button, a[href]') ?? [])]
        const first = stops[0]
        const last = stops[stops.length - 1]
        if (!first || !last) return
        if (e.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [onClose, set, keep])

  // The wheel zooms about the pointer. It is a listener of its own because React's is passive and the page must not scroll under the picture.
  useEffect(() => {
    const el = stage.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const v = now.current
      set(keep(zoomAbout(v, scaleAfterWheel(v.scale, e.deltaY), centred(e))))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [set, keep, centred])

  // A turned phone or a resized window keeps the picture where it can be.
  useEffect(() => {
    window.addEventListener('resize', refit)
    return () => window.removeEventListener('resize', refit)
  }, [refit])

  // ── Fingers ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  const pointers = useRef(new Map<number, Touch>())
  const pinch = useRef<{ from: View; spread: number; mid: Touch } | null>(null)
  const start = useRef<Touch>({ x: 0, y: 0 })
  const moved = useRef(false)
  const onPicture = useRef(false)
  const lastTap = useRef<{ at: number; x: number; y: number } | null>(null)

  const down = (e: ReactPointerEvent<HTMLDivElement>) => {
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId)
    } catch {}
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (pointers.current.size === 1) {
      moved.current = false
      onPicture.current = e.target === img.current
      start.current = { x: e.clientX, y: e.clientY }
    } else if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()] as [Touch, Touch]
      moved.current = true
      pinch.current = { from: now.current, spread: spread(a, b) || 1, mid: centred({ clientX: midway(a, b).x, clientY: midway(a, b).y }) }
    }
  }
  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    const before = pointers.current.get(e.pointerId)
    if (!before) return
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (pointers.current.size >= 2 && pinch.current) {
      const [a, b] = [...pointers.current.values()] as [Touch, Touch]
      const p = pinch.current
      const mid = centred({ clientX: midway(a, b).x, clientY: midway(a, b).y })
      const held = zoomAbout(p.from, p.from.scale * (spread(a, b) / p.spread), p.mid)
      set(keep({ ...held, x: held.x + (mid.x - p.mid.x), y: held.y + (mid.y - p.mid.y) }))
    } else if (pointers.current.size === 1) {
      if (Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) > TAP_SLOP) moved.current = true
      const v = now.current
      if (v.scale > 1) set(keep({ ...v, x: v.x + (e.clientX - before.x), y: v.y + (e.clientY - before.y) }))
    }
  }
  const up = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointers.current.delete(e.pointerId)) return
    if (pointers.current.size < 2) pinch.current = null
    if (pointers.current.size > 0 || moved.current) return
    // A tap on the picture, twice in quick succession, zooms in or back out. (A tap beside it closes, but on the click that follows, `beside`.)
    if (!onPicture.current) return
    const at = Date.now()
    const last = lastTap.current
    if (last && at - last.at < DOUBLE_TAP_MS && Math.hypot(e.clientX - last.x, e.clientY - last.y) < DOUBLE_TAP_REACH) {
      lastTap.current = null
      set(keep(toggle(now.current, centred(e))))
    } else lastTap.current = { at, x: e.clientX, y: e.clientY }
  }
  // A tap beside the picture closes it, and on the CLICK, not the pointer's release: on a touch screen the click that follows a release lands on whatever is under that spot once the viewer is gone, so a
  // viewer that went at the release had the tap pressed through it onto the page's own buttons. Closing on the click uses the tap up, and the page behind never hears it.
  const beside = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget && !onPicture.current && !moved.current) onClose()
  }
  const lost = (e: ReactPointerEvent<HTMLDivElement>) => {
    pointers.current.delete(e.pointerId)
    if (pointers.current.size < 2) pinch.current = null
  }

  return createPortal(
    <div ref={dialog} className="viewer" role="dialog" aria-modal="true" aria-label={`Picture: ${name}`} tabIndex={-1} data-testid="picture-viewer">
      <div className="viewer-bar">
        <button type="button" className="viewer-btn" onClick={onClose} aria-label="Close the picture" data-testid="viewer-close">
          Close
        </button>
        <span className="viewer-name">{name}</span>
        <a className="viewer-btn" href={saveHref} download={name} data-testid="viewer-save">
          Save
        </a>
      </div>
      <div ref={stage} className="viewer-stage" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={lost} onClick={beside} data-testid="viewer-stage">
        {failed ? (
          <p className="viewer-failed" role="status" data-testid="viewer-failed">
            This picture could not be shown. Save it to look at it.
          </p>
        ) : (
          <img
            ref={img}
            src={src}
            alt={name}
            draggable={false}
            decoding="async"
            referrerPolicy="no-referrer"
            onError={() => setFailed(true)}
            // A picture's size is known once it loads: the box it is fitted to, and the bounds of a drag, come from it.
            onLoad={refit}
            style={{ ...(size && { width: size.width, height: size.height }), transform: `translate(${view.x}px, ${view.y}px) scale(${Math.min(view.scale, MOST_SCALE)})` }}
            data-testid="viewer-image"
          />
        )}
      </div>
    </div>,
    document.body,
  )
}
