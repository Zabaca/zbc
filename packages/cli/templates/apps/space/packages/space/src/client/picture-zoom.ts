// The arithmetic of the picture viewer's pinch, wheel and drag, apart from the page so it can be checked on its own. The picture is drawn fitted to the screen at scale 1 and
// moved with `translate(x, y) scale(s)` about its own centre; every point below is measured from the centre of the screen.

export interface View {
  scale: number
  x: number
  y: number
}

export const FIT: View = { scale: 1, x: 0, y: 0 }
/** Fitted is the smallest the picture goes; this is the most it magnifies. */
export const MOST_SCALE = 6
/** What a double tap or a double click magnifies to from fitted. */
export const TAP_SCALE = 2.5

export interface Box {
  width: number
  height: number
}

const between = (n: number, low: number, high: number): number => Math.min(high, Math.max(low, n))

/** The view kept where the picture still covers what it can: fitted it is centred, magnified it cannot be dragged past its own edges. `picture` is its fitted size, `stage` the screen's. */
export function settle(view: View, picture: Box, stage: Box): View {
  const scale = between(view.scale, 1, MOST_SCALE)
  const room = (shown: number, have: number) => Math.max(0, (shown * scale - have) / 2)
  const x = room(picture.width, stage.width)
  const y = room(picture.height, stage.height)
  // `+ 0` so that a centred picture is 0 and not -0.
  return { scale, x: between(view.x, -x, x) + 0, y: between(view.y, -y, y) + 0 }
}

/** The view after the scale becomes `scale` with the point `at` (from the centre) staying under the same spot of the picture, as a pinch or a wheel holds it. */
export function zoomAbout(view: View, scale: number, at: { x: number; y: number }): View {
  const next = between(scale, 1, MOST_SCALE)
  const ratio = next / view.scale
  return { scale: next, x: at.x - (at.x - view.x) * ratio, y: at.y - (at.y - view.y) * ratio }
}

/** A double tap: fitted goes to TAP_SCALE about the tap, anything magnified goes back to fitted. */
export function toggle(view: View, at: { x: number; y: number }): View {
  return view.scale > 1.01 ? FIT : zoomAbout(view, TAP_SCALE, at)
}

/** The scale after a turn of the wheel: smooth, a turn of 100 is a quarter more (or less), and a bigger turn counts as 100. */
export const scaleAfterWheel = (scale: number, deltaY: number): number => scale * Math.exp(-between(deltaY, -100, 100) * 0.0025)

export interface Touch {
  x: number
  y: number
}

/** The distance between two fingers, and the point midway. */
export const spread = (a: Touch, b: Touch): number => Math.hypot(a.x - b.x, a.y - b.y)
export const midway = (a: Touch, b: Touch): Touch => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })

/** The size a picture of `natural` size takes fitted whole inside the screen (as large as fits, never cropped); the screen's own when the picture's size is not known yet. */
export function fitted(natural: Box, stage: Box): Box {
  if (natural.width <= 0 || natural.height <= 0) return stage
  const by = Math.min(stage.width / natural.width, stage.height / natural.height)
  return { width: natural.width * by, height: natural.height * by }
}
