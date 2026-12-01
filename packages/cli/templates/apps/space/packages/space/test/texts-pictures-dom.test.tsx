// In a stand-in DOM over the local fixtures: Tessa attaches ONE picture to a reply in a TEXT chat (a person's: the reply box of a business sender's chat is not there), is told the same limits as for Telegram, and sends it as
// a text. Press-level: what is asked of the inbox and what the person sees. The DOM is registered for this file only. What no stand-in shows is the phone, and the real inbox's own checks (its tests: texts-pictures).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { northfield } from '../../workspace/test/helpers'
import { mount, realFetch, sleep, standInWorker } from './compose-support'

beforeAll(() => {
  GlobalRegistrator.register()
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
  globalThis.fetch = realFetch
})

const ELI = 'mail:c-tx-eli'
const BANK = 'mail:c-tx-bank'
const MARIA = 'mail:c-tg-maria'
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]
const picture = (name = 'Screenshot.png', bytes: number[] = PNG, type = 'image/png') => new File([new Uint8Array(bytes)], name, { type })

async function openConversation(key: string) {
  const { ConversationPane } = await import('../src/client/Conversation')
  const { meOf } = await import('../src/app')
  const me = meOf({ address: 'tessa@northfield.example', name: 'Tessa' }, northfield())
  return mount((h) => h(ConversationPane, { me, scope: 'mail', convKey: key, refreshes: 0, fromClosed: false, onChanged: () => undefined, go: () => undefined }) as never)
}

describe('what a text chat’s reply box offers', () => {
  test('a chat with a person has Attach picture with the limits said; a business sender’s chat has no reply box and so none', async () => {
    standInWorker()
    const person = await openConversation(ELI)
    expect(person.q('picture-button')?.textContent).toBe('Attach picture')
    expect(person.q('picture-limits')?.textContent ?? '').toContain('One picture, PNG or JPEG, at most 10 MB')
    expect(person.q<HTMLInputElement>('picture-input')?.accept).toBe('image/png,image/jpeg')
    await person.unmount()

    const bank = await openConversation(BANK)
    expect(bank.q('composer')).toBeNull()
    expect(bank.q('picture-button')).toBeNull()
    await bank.unmount()
  })

  test('a picture that is not a PNG or a JPEG is refused in words before Send, with no word of Telegram in them', async () => {
    standInWorker()
    const page = await openConversation(ELI)
    await page.attach(page.q('picture-input'), [picture('cat.png', [...new TextEncoder().encode('<script>alert(1)</script>')])])
    await page.wait(30)
    const why = page.q('picture-why')?.textContent ?? ''
    expect(why).toBe('cat.png is not a PNG or a JPEG, so it cannot go as a picture.')
    expect(why).not.toContain('Telegram')
    expect(page.q<HTMLButtonElement>('send')?.disabled).toBe(true)
    await page.unmount()
  })
})

describe('pressing Send in a text chat', () => {
  test('posts the words and the one picture to the form the space takes files on, says it is sending as a text, and clears the box', async () => {
    const worker = standInWorker()
    const page = await openConversation(ELI)
    await page.type(page.q('compose-text'), 'Here is the list.')
    await page.attach(page.q('picture-input'), [picture('Price list.png')])
    await page.wait(30)
    await page.submit(page.q('compose-text'))
    const sends = worker.calls.filter((c) => c.path === '/api/email/files')
    expect(sends).toHaveLength(1)
    const form = sends[0]?.body as { json: string; file: string }
    expect(form.file).toBe('Price list.png')
    expect(JSON.parse(form.json)).toMatchObject({ text: 'Here is the list.', conversationId: 't-tx-eli' })
    expect(page.q('compose-notice')?.textContent).toContain('Sending as a text.')
    expect(page.q('picture-chosen')).toBeNull()
    const sent = worker.apps.inbox.asked.sends.at(-1) as { attachments?: { bytes: Uint8Array }[]; text: string }
    expect(sent.text).toBe('Here is the list.')
    expect([...(sent.attachments?.[0]?.bytes ?? [])]).toEqual(PNG)
    await page.unmount()
  })

  test('a picture alone goes with no words', async () => {
    const worker = standInWorker()
    const page = await openConversation(ELI)
    await page.attach(page.q('picture-input'), [picture()])
    await page.wait(30)
    await sleep(0)
    await page.submit(page.q('compose-text'))
    const form = worker.calls.filter((c) => c.path === '/api/email/files')[0]?.body as { json: string }
    expect(JSON.parse(form.json)).toMatchObject({ text: '' })
    await page.unmount()
  })

  test('a Telegram chat is still a Telegram chat: its own words, its own notice', async () => {
    const worker = standInWorker()
    const page = await openConversation(MARIA)
    await page.attach(page.q('picture-input'), [picture()])
    await page.wait(30)
    await page.submit(page.q('compose-text'))
    expect(worker.calls.filter((c) => c.path === '/api/email/files')).toHaveLength(1)
    expect(page.q('compose-notice')?.textContent).toContain('Sending on Telegram')
    await page.unmount()
  })
})
