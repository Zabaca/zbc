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
  // The mode that photographs a draft: Claude's draft with a picture is on the card, over a Send button, which is what a tap beside the viewer's picture must not press.
  space = await startSpace({ portEnv: 'SPACE_E2E_PORT_SPACE', fixtures: 'telegram-pictures' })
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

// ── On a touch screen ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
// The click that follows a tap lands on whatever is under that spot. A viewer that closed when the finger LIFTED had the tap pressed through onto the page behind it: a tap beside the picture
// pressed "Send as it stands" on a draft's card (a send went out) and followed "Send for signature". It closes on the click itself now.
for (const vp of [{ width: 390, height: 844 }, { width: 412, height: 915 }]) {
  describe(`a tap beside the picture on a touch screen at ${vp.width}px`, () => {
    test('closes the viewer and presses nothing behind it: no request goes out, nothing navigates, no entry is left', async () => {
      const ctx = await browser.newContext({ viewport: vp, hasTouch: true, isMobile: true })
      const page = await ctx.newPage()
      const errors: string[] = []
      page.on('pageerror', (e) => errors.push(e.message))
      const writes: string[] = []
      page.on('request', (r) => {
        if (r.method() !== 'GET') writes.push(`${r.method()} ${new URL(r.url()).pathname}`)
      })
      await page.goto(`${space.base}/inbox`)
      await page.waitForSelector('[data-testid="row"]')
      await openConversation(page, space.base, 'mail:c-tg-sam')
      const thumb = page.locator('[data-testid="draft-picture"] [data-testid="picture-open"]').first()
      await thumb.waitFor()
      await page.locator('[data-testid="send-draft"]').first().scrollIntoViewIfNeeded()
      await thumb.scrollIntoViewIfNeeded()
      // What is on the page under the screen, with where its middle is: the draft's buttons and the header's links among them.
      const under = await page.evaluate(() =>
        [...document.querySelectorAll('button, a[href], textarea, input')]
          .map((el) => {
            const r = el.getBoundingClientRect()
            return { what: `${el.tagName}[${el.getAttribute('data-testid') ?? ''}]`, x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }
          })
          .filter((t) => t.w > 0 && t.h > 0 && t.y > 90 && t.y < window.innerHeight && t.x > 0 && t.x < window.innerWidth),
      )
      const where = page.url()
      await thumb.tap()
      await viewer(page).waitFor()
      await pictureLoaded(page)
      const box = await page.locator('[data-testid="viewer-image"]').boundingBox()
      const beside = under.filter((t) => box && (t.y < box.y - 4 || t.y > box.y + box.height + 4 || t.x < box.x - 4 || t.x > box.x + box.width + 4))
      // The draft's own Send is among what a tap beside the picture lands over.
      expect(beside.map((t) => t.what)).toContain('BUTTON[send-draft]')
      const lengthBefore = await historyLength(page)
      for (const t of beside.slice(0, 8)) {
        await page.touchscreen.tap(t.x, t.y)
        await viewer(page).waitFor({ state: 'detached' })
        await page.waitForTimeout(400)
        expect(page.url()).toBe(where)
        expect(writes).toEqual([])
        await thumb.tap()
        await viewer(page).waitFor()
        await pictureLoaded(page)
      }
      await page.touchscreen.tap(beside[0]?.x ?? 5, beside[0]?.y ?? 200)
      await viewer(page).waitFor({ state: 'detached' })
      await page.waitForTimeout(400)
      expect(writes).toEqual([])
      expect(page.url()).toBe(where)
      expect(await historyLength(page)).toBeLessThanOrEqual(lengthBefore)
      expect(await page.evaluate(() => window.history.state)).toBeNull()
      expect(errors).toEqual([])
      await ctx.close()
    })
  })
}

// ── The out-of-date line ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('a page kept open over a deploy', () => {
  test('the out-of-date line does not cover the viewer’s Close and Save, and a reload with the viewer open leaves no Back that does nothing', async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    const page = await ctx.newPage()
    // Every answer says the space was deployed since the page was opened.
    await page.route('**/api/me', async (route) => {
      const res = await route.fetch()
      await route.fulfill({ response: res, headers: { ...res.headers(), 'x-space-build': 'some-other-build' } })
    })
    await page.goto(`${space.base}/inbox`)
    await page.waitForSelector('[data-testid="row"]')
    await openConversation(page, space.base, 'mail:c-tg-sam')
    await page.waitForSelector('[data-testid="out-of-date"]')
    await page.locator('[data-file="picture"] [data-testid="picture-open"]').first().tap()
    await viewer(page).waitFor()
    for (const id of ['viewer-close', 'viewer-save']) {
      const hit = await page.evaluate((testid) => {
        const b = (document.querySelector(`[data-testid="${testid}"]`) as HTMLElement).getBoundingClientRect()
        return document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)?.closest('[data-testid]')?.getAttribute('data-testid')
      }, id)
      expect(hit).toBe(id)
    }
    await page.screenshot({ path: shots ? `${shots}/viewer-out-of-date-390.png` : undefined })

    // Reloaded with the viewer open (the pull of a phone's page): the entry and its mark are kept by the browser, and the page steps back over it.
    const url = page.url()
    await page.reload()
    await page.waitForSelector('[data-file="picture"] img')
    await page.waitForFunction(() => window.history.state === null)
    expect(page.url()).toBe(url)
    expect(await viewer(page).count()).toBe(0)
    // One Back goes to the list: the viewer's entry is not a Back that does nothing.
    await page.goBack()
    await page.waitForSelector('[data-testid="row"]')
    expect(new URL(page.url()).pathname).toBe('/inbox')
    await ctx.close()
  })
})
