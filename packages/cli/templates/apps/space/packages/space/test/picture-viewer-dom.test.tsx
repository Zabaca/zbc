// In a stand-in DOM over the local fixtures: a picture in a conversation (a Telegram chat's, an email's, a draft's) opens in a viewer over the page, and the phone's Back closes it and
// leaves the person in the conversation. The stand-in DOM's own history cannot go back, so a small one of the browser's shape stands in for it (`installHistory`): a list of entries, a
// `back()` that moves one entry and says `popstate` after, as a browser does. Press-level: what the person sees and which entries are left behind. The DOM is registered for this file only.
// What no stand-in shows is a real Back and a real pinch: e2e/picture-viewer.test.ts.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { northfield } from '../../workspace/test/helpers'
import { moveTo, skipStaleViewerEntries } from '../src/client/PictureViewer'
import { mount, realFetch, sleep, standInWorker } from './compose-support'

beforeAll(() => {
  GlobalRegistrator.register()
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
  globalThis.fetch = realFetch
})

const SAM = 'mail:c-tg-sam'
const RIDGEWAY = 'mail:c-lead'

/** A browser's session history in the page: entries, a position, and a Back that moves one entry and says `popstate` after. `backs` counts the times the page asked to go back. */
function installHistory() {
  const entries: { state: unknown }[] = [{ state: null }]
  let at = 0
  let backs = 0
  const fake = {
    get state() {
      return entries[at]?.state ?? null
    },
    get length() {
      return entries.length
    },
    pushState(state: unknown) {
      entries.splice(at + 1)
      entries.push({ state })
      at += 1
    },
    replaceState(state: unknown) {
      entries[at] = { state }
    },
    back() {
      backs += 1
      if (at === 0) return
      at -= 1
      setTimeout(() => window.dispatchEvent(new PopStateEvent('popstate', { state: entries[at]?.state })), 0)
    },
  }
  Object.defineProperty(window, 'history', { value: fake, configurable: true })
  return { position: () => at, length: () => entries.length, backs: () => backs, state: () => fake.state }
}

async function openConversation(key: string, mode: Parameters<typeof standInWorker>[0] = '1') {
  standInWorker(mode)
  const { ConversationPane } = await import('../src/client/Conversation')
  const { meOf } = await import('../src/app')
  const me = meOf({ address: 'tessa@northfield.example', name: 'Tessa' }, northfield())
  return mount((h) => h(ConversationPane, { me, scope: 'mail', convKey: key, refreshes: 0, fromClosed: false, onChanged: () => undefined, go: () => undefined }) as never)
}

const viewer = () => document.querySelector('[data-testid="picture-viewer"]') as HTMLElement | null
const pick = (testid: string) => document.querySelector(`[data-testid="${testid}"]`) as HTMLElement | null

/** The phone's Back button, and a moment for the page to hear it. */
async function pressBack(h: ReturnType<typeof installHistory>) {
  const { act } = await import('react')
  await act(async () => {
    window.history.back()
    await sleep(40)
  })
  return h
}

async function pointer(el: Element, type: 'pointerdown' | 'pointerup' | 'click', at = { x: 5, y: 5 }) {
  const { act } = await import('react')
  await act(async () => {
    const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: at.x, clientY: at.y })
    Object.defineProperty(e, 'pointerId', { value: 1 })
    el.dispatchEvent(e)
    await sleep(10)
  })
}

async function key(k: string) {
  const { act } = await import('react')
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }))
    await sleep(40)
  })
}

describe('opening a picture', () => {
  test('a tap on a Telegram picture opens the viewer over the page with the picture, its name and Save, and pushes one history entry; nothing leaves the page', async () => {
    const h = installHistory()
    const page = await openConversation(SAM)
    expect(viewer()).toBeNull()
    const thumbs = page.all('picture-open')
    expect(thumbs.length).toBe(4)
    // No picture is a link out of the page any more.
    expect(document.querySelectorAll('[data-file="picture"] a').length).toBe(0)

    await page.click(thumbs[0] as HTMLElement)
    expect(viewer()).not.toBeNull()
    expect(viewer()?.getAttribute('aria-modal')).toBe('true')
    const img = pick('viewer-image') as HTMLImageElement
    expect(img.getAttribute('src')).toStartWith('/api/attachment?m=')
    expect(img.getAttribute('src')).toContain('how=view')
    const save = pick('viewer-save') as HTMLAnchorElement
    expect(save.getAttribute('download')).toBe('Photo.jpg')
    expect(save.getAttribute('href')).toStartWith('/api/attachment?m=')
    expect(h.length()).toBe(2)
    expect(h.state()).toEqual({ spacePictureViewer: '1' })
    await page.unmount()
  })

  test('an email’s picture and a draft’s picture open in the same viewer', async () => {
    installHistory()
    const mail = await openConversation(RIDGEWAY)
    const first = mail.all('picture-open')[0]
    expect(first).toBeDefined()
    await mail.click(first as HTMLElement)
    expect(viewer()).not.toBeNull()
    expect((pick('viewer-image') as HTMLImageElement).getAttribute('src')).toContain('how=view')
    await key('Escape')
    await mail.unmount()

    installHistory()
    const draft = await openConversation(SAM, 'telegram-pictures')
    const card = document.querySelector('[data-testid="draft-picture"] [data-testid="picture-open"]') as HTMLElement | null
    expect(card).not.toBeNull()
    await draft.click(card)
    expect(viewer()).not.toBeNull()
    expect(pick('viewer-save')?.getAttribute('download')).toBe('picture.png')
    await draft.unmount()
  })

  test('voice notes and videos keep their players and have no viewer to open', async () => {
    installHistory()
    const page = await openConversation(SAM)
    expect(document.querySelectorAll('[data-file="voice"] audio').length).toBeGreaterThan(0)
    expect(document.querySelectorAll('[data-file="voice"] [data-testid="picture-open"], [data-file="video"] [data-testid="picture-open"]').length).toBe(0)
    await page.unmount()
  })
})

describe('closing it', () => {
  test('the phone’s Back closes the viewer, leaves the conversation open, and asks for no Back of its own', async () => {
    const h = installHistory()
    const page = await openConversation(SAM)
    await page.click(page.all('picture-open')[0] as HTMLElement)
    expect(h.position()).toBe(1)
    await pressBack(h)
    expect(viewer()).toBeNull()
    expect(page.q('files')).not.toBeNull()
    expect(h.position()).toBe(0)
    // One Back was the person's; the viewer asked for none.
    expect(h.backs()).toBe(1)
    await page.unmount()
  })

  test('Close, a tap beside the picture and Escape each close it and pop its entry once, so the next Back does not go over nothing', async () => {
    const h = installHistory()
    const page = await openConversation(SAM)
    const first = page.all('picture-open')[0] as HTMLElement

    // Close.
    await page.click(first)
    await page.click(pick('viewer-close'))
    await sleep(40)
    expect(viewer()).toBeNull()
    expect(h.position()).toBe(0)
    expect(h.backs()).toBe(1)

    // A tap beside the picture (on the backdrop).
    await page.click(first)
    expect(h.position()).toBe(1)
    const stage = pick('viewer-stage') as HTMLElement
    await pointer(stage, 'pointerdown')
    await pointer(stage, 'pointerup')
    // The release alone closes nothing: the click that follows it is what closes, so that click is the viewer's and never lands on the page behind.
    await sleep(40)
    expect(viewer()).not.toBeNull()
    await pointer(stage, 'click')
    await sleep(40)
    expect(viewer()).toBeNull()
    expect(h.position()).toBe(0)
    expect(h.backs()).toBe(2)

    // Escape.
    await page.click(first)
    await key('Escape')
    expect(viewer()).toBeNull()
    expect(h.position()).toBe(0)
    expect(h.backs()).toBe(3)

    // Opened again after all of that it is still one entry, and Back still closes it.
    await page.click(first)
    expect(h.position()).toBe(1)
    expect(h.length()).toBe(2)
    await pressBack(h)
    expect(viewer()).toBeNull()
    expect(h.backs()).toBe(4)
    expect(h.position()).toBe(0)
    await page.unmount()
  })

  test('a tap on the picture itself does not close it', async () => {
    const h = installHistory()
    const page = await openConversation(SAM)
    await page.click(page.all('picture-open')[0] as HTMLElement)
    const img = pick('viewer-image') as HTMLElement
    await pointer(img, 'pointerdown')
    await pointer(img, 'pointerup')
    // With the pointer captured by the stage the click is the stage's even when the finger was on the picture: where the finger went DOWN decides.
    await pointer(pick('viewer-stage') as HTMLElement, 'click')
    await sleep(40)
    expect(viewer()).not.toBeNull()
    expect(h.position()).toBe(1)
    await page.unmount()
  })

  test('a popstate the page itself says (it rewrites its address) does not close the viewer', async () => {
    const h = installHistory()
    const page = await openConversation(SAM)
    await page.click(page.all('picture-open')[0] as HTMLElement)
    const { act } = await import('react')
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'))
      await sleep(30)
    })
    expect(viewer()).not.toBeNull()
    expect(h.position()).toBe(1)
    await page.unmount()
  })

  test('the conversation going away while the viewer is open takes its entry back with it', async () => {
    const h = installHistory()
    const page = await openConversation(SAM)
    await page.click(page.all('picture-open')[0] as HTMLElement)
    expect(h.position()).toBe(1)
    await page.unmount()
    await sleep(40)
    expect(viewer()).toBeNull()
    expect(h.position()).toBe(0)
  })

  test('while it is open the page’s own keys are off (it is a modal), and the focus is in it and comes back to the thumbnail', async () => {
    installHistory()
    const page = await openConversation(SAM)
    const first = page.all('picture-open')[0] as HTMLElement
    await page.click(first)
    const { modalOpen } = await import('../src/client/close')
    expect(modalOpen(document)).toBe(true)
    expect(document.activeElement).toBe(viewer())
    await key('Escape')
    expect(modalOpen(document)).toBe(false)
    expect(document.activeElement).toBe(first)
    await page.unmount()
  })
})

describe('the page moving on, and entries left over', () => {
  test('a text chat’s picture is open when the page moves to another place (a tap on a notification): the place takes over the viewer’s entry, the viewer closes with no Back of its own, and one Back goes where it went before', async () => {
    const h = installHistory()
    const page = await openConversation('mail:c-tx-eli')
    const thumb = page.q('picture-open')
    expect(thumb).not.toBeNull()
    await page.click(thumb)
    expect(viewer()).not.toBeNull()
    expect(h.position()).toBe(1)
    const { act } = await import('react')
    await act(async () => {
      moveTo('/inbox/elsewhere')
      await sleep(40)
    })
    expect(viewer()).toBeNull()
    // Replaced, not pushed on: still two entries, the top one the new place, and nothing asked to go back.
    expect(h.length()).toBe(2)
    expect(h.position()).toBe(1)
    expect(h.state()).toBeNull()
    expect(h.backs()).toBe(0)
    await pressBack(h)
    expect(h.position()).toBe(0)
    await page.unmount()
  })

  test('with no viewer open the page moves on by a new entry as it always did', async () => {
    const h = installHistory()
    moveTo('/inbox/elsewhere')
    expect(h.length()).toBe(2)
    expect(h.position()).toBe(1)
  })

  test('an entry with a viewer’s mark and no viewer (a reload with it open, a Forward onto one) is stepped back over, at the start and whenever one is landed on', async () => {
    const h = installHistory()
    window.history.pushState({ spacePictureViewer: '9' }, '')
    expect(h.position()).toBe(1)
    const stop = skipStaleViewerEntries()
    expect(h.backs()).toBe(1)
    await sleep(30)
    expect(h.position()).toBe(0)
    // Forward onto it (the fake has no Forward, so put it on top as a landing would).
    const { act } = await import('react')
    window.history.pushState({ spacePictureViewer: '10' }, '')
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'))
      await sleep(30)
    })
    expect(h.backs()).toBe(2)
    expect(h.position()).toBe(0)
    stop()
  })
})
