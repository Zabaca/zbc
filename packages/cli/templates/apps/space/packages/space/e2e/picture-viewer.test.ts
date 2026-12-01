// In a real browser, over the production bundle with the dev bypass and the local fixtures: a picture in a conversation opens in a viewer over the page and never in a tab of its own; the
// browser's own Back closes it and leaves the person in the conversation; Close, a tap beside the picture and Escape close it and leave no entry the next Back would spend on nothing; a
// pinch and the wheel zoom it; and Save is the file's own address. What no bun test can show: a real session history, real Back, and that the viewer fits a phone.
//
//   bun test e2e/picture-viewer.test.ts
//   PICTURE_SHOTS=/tmp/shots bun test e2e/picture-viewer.test.ts   also writes each screen at 1440px and 390px
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync } from 'node:fs'
import type { Page } from 'playwright'
import { type E2eBrowser, launchBrowser } from '@space/forms/e2e/browser'
import { type Space, startSpace } from './server'

let space: Space
let browser: E2eBrowser
beforeAll(async () => {
  space = await startSpace({ portEnv: 'SPACE_E2E_PORT_SPACE' })
  browser = await launchBrowser()
}, 300_000)
setDefaultTimeout(90_000)
afterEach(() => browser?.closeContexts(), 60_000)
afterAll(async () => {
  await browser?.stop()
  await space?.kill()
}, 90_000)

const shots = process.env.PICTURE_SHOTS
if (shots) mkdirSync(shots, { recursive: true })

const SIZES = { '1440': { width: 1440, height: 900 }, '390': { width: 390, height: 844 } } as const

async function openWindow(size: keyof typeof SIZES) {
  const ctx = await browser.newContext({ viewport: SIZES[size] })
  const page = await ctx.newPage()
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const opened: string[] = []
  ctx.on('page', (p) => opened.push(p.url()))
  const shot = async (name: string) => {
    if (!shots) return
    await page.waitForTimeout(400)
    await page.screenshot({ path: `${shots}/${name}-${size}.png` })
  }
  return { page, errors, opened, shot, base: space.base }
}

const viewer = (page: Page) => page.locator('[data-testid="picture-viewer"]')
const historyLength = (page: Page) => page.evaluate(() => window.history.length)
/** The picture has loaded and the viewer has fitted it (it sets the picture's box once it knows the picture's size). */
const pictureLoaded = (page: Page) =>
  page.waitForFunction(() => {
    const img = document.querySelector('[data-testid="viewer-image"]') as HTMLImageElement | null
    return img !== null && img.complete && img.naturalWidth > 0 && img.style.width !== ''
  })
/** The scale the viewer's picture is drawn at: the first number of `matrix(a, b, c, d, e, f)`, 1 when nothing is applied. */
const scaleOf = (page: Page) =>
  page.evaluate(() => {
    const m = /matrix\(([^,]+),/.exec(getComputedStyle(document.querySelector('[data-testid="viewer-image"]') as HTMLElement).transform)
    return m ? Number(m[1]) : 1
  })

async function openConversation(page: Page, base: string, key: string) {
  await page.goto(`${base}/inbox/${encodeURIComponent(key)}`)
  await page.waitForSelector('[data-file="picture"] img')
  await page.waitForFunction(() => [...document.querySelectorAll('[data-file="picture"] img')].every((i) => (i as HTMLImageElement).complete && (i as HTMLImageElement).naturalWidth > 0))
}

for (const size of ['1440', '390'] as const) {
  describe(`the picture viewer at ${size}px`, () => {
    test('a tap opens the picture over the page, fitted, in no tab of its own; Back closes it and the conversation is still there; the next Back leaves the conversation as it always did', async () => {
      const w = await openWindow(size)
      await w.page.goto(`${w.base}/inbox`)
      await w.page.waitForSelector('[data-testid="row"]')
      await openConversation(w.page, w.base, 'mail:c-tg-sam')
      const before = await historyLength(w.page)
      const where = w.page.url()

      await w.page.locator('[data-file="picture"] [data-testid="picture-open"]').first().click()
      await viewer(w.page).waitFor()
      await pictureLoaded(w.page)
      expect(w.opened).toEqual([])
      expect(w.page.url()).toBe(where)
      expect(await historyLength(w.page)).toBe(before + 1)
      // Fitted: inside the screen, touching one side of it at least.
      const box = await w.page.locator('[data-testid="viewer-image"]').boundingBox()
      expect(box).not.toBeNull()
      const win = SIZES[size]
      expect((box?.width ?? 0) <= win.width + 0.5 && (box?.height ?? 0) <= win.height + 0.5).toBe(true)
      expect(Math.max((box?.width ?? 0) / win.width, (box?.height ?? 0) / win.height)).toBeGreaterThan(0.95)
      // Save is the file's own address, saved under the file's name.
      expect(await w.page.locator('[data-testid="viewer-save"]').getAttribute('href')).toContain('/api/attachment?m=')
      expect(await w.page.locator('[data-testid="viewer-save"]').getAttribute('download')).toBe('Photo.jpg')
      await w.shot('viewer-open')

      // The browser's Back, as the phone's does.
      await w.page.goBack()
      await viewer(w.page).waitFor({ state: 'detached' })
      expect(w.page.url()).toBe(where)
      expect(await w.page.locator('[data-testid="files"]').count()).toBeGreaterThan(0)
      expect(await w.page.evaluate(() => window.history.state)).toBeNull()

      // And one more Back goes where Back went before: to the list, not to nothing.
      await w.page.goBack()
      await w.page.waitForSelector('[data-testid="row"]')
      expect(new URL(w.page.url()).pathname).toBe('/inbox')
      expect(w.errors).toEqual([])
    })

    test('Close, a tap beside the picture and Escape each close it and leave no entry behind: the Back after them leaves the conversation at once', async () => {
      const w = await openWindow(size)
      // A little taller than the shot's window: the stand-in picture has the screen's own proportions at 1440px, and a tap beside the picture needs some screen beside it.
      await w.page.setViewportSize({ width: SIZES[size].width, height: SIZES[size].height + 100 })
      await w.page.goto(`${w.base}/inbox`)
      await w.page.waitForSelector('[data-testid="row"]')
      await openConversation(w.page, w.base, 'mail:c-tg-sam')
      const thumb = w.page.locator('[data-file="picture"] [data-testid="picture-open"]').first()
      const before = await historyLength(w.page)
      const where = w.page.url()

      for (const way of ['close', 'backdrop', 'escape'] as const) {
        await thumb.click()
        await viewer(w.page).waitFor()
        await pictureLoaded(w.page)
        if (way === 'close') await w.page.locator('[data-testid="viewer-close"]').click()
        else if (way === 'backdrop') await w.page.mouse.click(8, SIZES[size].height + 100 - 8)
        else await w.page.keyboard.press('Escape')
        await viewer(w.page).waitFor({ state: 'detached' })
        // The viewer's entry is gone from where the person is, so one Back is the person's own.
        await w.page.waitForFunction((was) => window.history.state === null && location.href === was, where)
        expect(await w.page.evaluate(() => window.history.state)).toBeNull()
      }
      // A tap on the picture itself leaves it open.
      await thumb.click()
      await viewer(w.page).waitFor()
      await pictureLoaded(w.page)
      await w.page.locator('[data-testid="viewer-image"]').click()
      await w.page.waitForTimeout(500)
      expect(await viewer(w.page).count()).toBe(1)
      await w.page.keyboard.press('Escape')
      await viewer(w.page).waitFor({ state: 'detached' })

      // Three opens and closes later the very next Back leaves the conversation for the list.
      expect(await historyLength(w.page)).toBeLessThanOrEqual(before + 4)
      await w.page.goBack()
      await w.page.waitForSelector('[data-testid="row"]')
      expect(new URL(w.page.url()).pathname).toBe('/inbox')
      expect(w.errors).toEqual([])
    })

    test('a pinch and the wheel zoom the picture, a drag moves it, a double tap goes in and back out, and it never leaves its own edges behind the screen', async () => {
      const w = await openWindow(size)
      await openConversation(w.page, w.base, 'mail:c-tg-sam')
      await w.page.locator('[data-file="picture"] [data-testid="picture-open"]').first().click()
      await viewer(w.page).waitFor()
      await pictureLoaded(w.page)
      expect(await scaleOf(w.page)).toBe(1)

      // The wheel.
      const win = SIZES[size]
      await w.page.mouse.move(win.width / 2, win.height / 2)
      await w.page.mouse.wheel(0, -300)
      await w.page.waitForFunction(() => /matrix\(([^,]+),/.test(getComputedStyle(document.querySelector('[data-testid="viewer-image"]') as HTMLElement).transform))
      // One turn of the wheel is a bounded step (a quarter more), however far it turned.
      expect(await scaleOf(w.page)).toBeGreaterThan(1.2)
      await w.shot('viewer-zoomed')
      await w.page.keyboard.press('0')
      await w.page.waitForFunction(() => getComputedStyle(document.querySelector('[data-testid="viewer-image"]') as HTMLElement).transform === 'none' || /matrix\(1,/.test(getComputedStyle(document.querySelector('[data-testid="viewer-image"]') as HTMLElement).transform))
      expect(await scaleOf(w.page)).toBe(1)

      // Two fingers moving apart, as the browser's pointer events say it (Playwright has no touch pinch of its own).
      await w.page.evaluate(
        ({ cx, cy }) => {
          const stage = document.querySelector('[data-testid="viewer-stage"]') as HTMLElement
          const fire = (type: string, id: number, x: number, y: number) =>
            stage.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: id, pointerType: 'touch', isPrimary: id === 1, clientX: x, clientY: y }))
          fire('pointerdown', 1, cx - 20, cy)
          fire('pointerdown', 2, cx + 20, cy)
          for (let i = 1; i <= 10; i += 1) {
            fire('pointermove', 1, cx - 20 - i * 12, cy)
            fire('pointermove', 2, cx + 20 + i * 12, cy)
          }
          fire('pointerup', 1, cx - 140, cy)
          fire('pointerup', 2, cx + 140, cy)
        },
        { cx: win.width / 2, cy: win.height / 2 },
      )
      await w.page.waitForTimeout(100)
      expect(await scaleOf(w.page)).toBeGreaterThan(3)
      // The pinch was not a tap: the viewer is open still.
      expect(await viewer(w.page).count()).toBe(1)

      // Dragged as far as it goes, the picture still covers the screen's middle.
      await w.page.mouse.move(win.width / 2, win.height / 2)
      await w.page.mouse.down()
      await w.page.mouse.move(win.width * 3, win.height * 3, { steps: 6 })
      await w.page.mouse.up()
      const box = await w.page.locator('[data-testid="viewer-image"]').boundingBox()
      expect((box?.x ?? 0) <= 0.5 && (box?.y ?? 0) <= 0.5).toBe(true)
      expect(await viewer(w.page).count()).toBe(1)

      // A double tap goes back to fitted from zoomed; and in again from fitted.
      await w.page.keyboard.press('0')
      await w.page.locator('[data-testid="viewer-image"]').dblclick()
      await w.page.waitForTimeout(100)
      expect(await scaleOf(w.page)).toBeGreaterThan(2)
      await w.page.locator('[data-testid="viewer-image"]').dblclick()
      await w.page.waitForTimeout(100)
      expect(await scaleOf(w.page)).toBe(1)
      expect(w.errors).toEqual([])
    })

    test('an email’s picture opens in the same viewer, and a voice note keeps its player', async () => {
      const w = await openWindow(size)
      await w.page.goto(`${w.base}/inbox/${encodeURIComponent('mail:c-lead')}`)
      await w.page.waitForSelector('[data-file="picture"] img')
      await w.page.locator('[data-file="picture"] [data-testid="picture-open"]').first().click()
      await viewer(w.page).waitFor()
      await pictureLoaded(w.page)
      expect(w.opened).toEqual([])
      await w.shot('viewer-email')
      await w.page.keyboard.press('Escape')
      await viewer(w.page).waitFor({ state: 'detached' })

      await openConversation(w.page, w.base, 'mail:c-tg-sam')
      expect(await w.page.locator('[data-file="voice"] audio').count()).toBeGreaterThan(0)
      expect(await w.page.locator('[data-file="voice"] [data-testid="picture-open"]').count()).toBe(0)
      expect(w.errors).toEqual([])
    })
  })
}
