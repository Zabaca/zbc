// The picture viewer's zoom arithmetic (src/client/picture-zoom.ts): where a pinch holds the picture, how far a drag may go, and what a double tap does.
import { describe, expect, test } from 'bun:test'
import { FIT, MOST_SCALE, TAP_SCALE, fitted, midway, scaleAfterWheel, settle, spread, toggle, zoomAbout } from '../src/client/picture-zoom'

const stage = { width: 400, height: 800 }

describe('fitting', () => {
  test('a wide picture fits the width and a tall one the height, whole and never cropped', () => {
    expect(fitted({ width: 1000, height: 500 }, stage)).toEqual({ width: 400, height: 200 })
    expect(fitted({ width: 500, height: 2000 }, stage)).toEqual({ width: 200, height: 800 })
  })
  test('a small picture is brought up to fill, and one of unknown size takes the whole screen', () => {
    expect(fitted({ width: 40, height: 20 }, stage)).toEqual({ width: 400, height: 200 })
    expect(fitted({ width: 0, height: 0 }, stage)).toEqual(stage)
  })
})

describe('holding a picture where it can be', () => {
  const picture = { width: 400, height: 200 }
  test('fitted, it is centred whatever it was moved to', () => {
    expect(settle({ scale: 1, x: 90, y: -40 }, picture, stage)).toEqual(FIT)
  })
  test('magnified it can be dragged to its own edges and no further', () => {
    // At 3x the picture is 1200 wide in a 400 screen: 400 either way; 600 tall in an 800 screen: it fits, so centred.
    expect(settle({ scale: 3, x: 900, y: 50 }, picture, stage)).toEqual({ scale: 3, x: 400, y: 0 })
    expect(settle({ scale: 3, x: -900, y: 0 }, picture, stage)).toEqual({ scale: 3, x: -400, y: 0 })
  })
  test('the scale stays between fitted and the most', () => {
    expect(settle({ scale: 0.4, x: 0, y: 0 }, picture, stage).scale).toBe(1)
    expect(settle({ scale: 99, x: 0, y: 0 }, picture, stage).scale).toBe(MOST_SCALE)
  })
})

describe('zooming about a point', () => {
  test('the spot under the fingers stays under them', () => {
    const at = { x: 100, y: -50 }
    const v = zoomAbout({ scale: 1, x: 0, y: 0 }, 2, at)
    // The picture's point that was under `at` (its own coordinates are `at` at scale 1) is drawn at translate + scale * point, which is `at` again.
    expect(v.x + v.scale * at.x).toBe(at.x)
    expect(v.y + v.scale * at.y).toBe(at.y)
    expect(v).toEqual({ scale: 2, x: -100, y: 50 })
  })
  test('about the centre it only scales, and fitted is as small as it goes', () => {
    expect(zoomAbout({ scale: 1, x: 0, y: 0 }, 3, { x: 0, y: 0 })).toEqual({ scale: 3, x: 0, y: 0 })
    expect(zoomAbout({ scale: 2, x: 30, y: 30 }, 0.2, { x: 0, y: 0 }).scale).toBe(1)
  })
})

describe('a double tap', () => {
  test('zooms in about the tap from fitted, and back to fitted from anything magnified', () => {
    const v = toggle(FIT, { x: 50, y: 20 })
    expect(v.scale).toBe(TAP_SCALE)
    expect(toggle(v, { x: 0, y: 0 })).toEqual(FIT)
  })
})

describe('the wheel and the fingers', () => {
  test('a turn of the wheel zooms in for up and out for down, by a bounded step', () => {
    expect(scaleAfterWheel(1, -100)).toBeGreaterThan(1)
    expect(scaleAfterWheel(1, 100)).toBeLessThan(1)
    expect(scaleAfterWheel(1, -100000)).toBe(scaleAfterWheel(1, -100))
  })
  test('the spread of two fingers and the point between them', () => {
    expect(spread({ x: 0, y: 0 }, { x: 3, y: 4 })).toBe(5)
    expect(midway({ x: 0, y: 0 }, { x: 10, y: 20 })).toEqual({ x: 5, y: 10 })
  })
})
