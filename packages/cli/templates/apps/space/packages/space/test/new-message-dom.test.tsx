// New message in the Inbox, as a browser runs it, in a stand-in DOM over the Worker's own functions and the invented people of the local fixtures: a person is picked first, then the way to
// reach them. Email goes to the New email box on their address, a Telegram chat that takes a reply opens their conversation on it, a text chat opens their conversation with the words that the
// phone sends it, and a person with no Telegram chat is told to start one there. The DOM is registered for this file only, so React is imported after it.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { mount, realFetch, standInWorker } from './compose-support'

beforeAll(() => {
  GlobalRegistrator.register()
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
  globalThis.fetch = realFetch
})

async function openNew() {
  const { NewInboxMessagePane } = await import('../src/client/NewInboxMessage')
  const went: string[] = []
  const page = await mount((h) => h(NewInboxMessagePane, { go: (p: string) => void went.push(p) }) as never)
  return { page, went }
}

async function pick(page: Awaited<ReturnType<typeof openNew>>['page'], name: string) {
  await page.type(page.q('nm-search'), name)
  const person = page.all('nm-person').find((b) => b.textContent?.includes(name))
  await page.click(person ?? null)
  await page.wait(200)
}

const waysOn = (page: Awaited<ReturnType<typeof openNew>>['page']) => page.all('nm-way').map((b) => [b.getAttribute('data-way'), b.querySelector('span')?.textContent])

describe('New message in the Inbox', () => {
  test('lists the people the space knows and no automated sender, and narrows them by name', async () => {
    standInWorker()
    const { page } = await openNew()
    const names = page.all('nm-person').map((b) => b.querySelector('.nm-person-name')?.textContent)
    expect(names).toContain('Maria Lopez')
    expect(names).not.toContain('Build Bot')
    await page.type(page.q('nm-search'), 'maria')
    expect(page.all('nm-person').map((b) => b.querySelector('.nm-person-name')?.textContent)).toEqual(['Maria Lopez'])
    await page.unmount()
  })

  test('an address no one has is offered as an email, and goes to the New email box on it', async () => {
    standInWorker()
    const { page, went } = await openNew()
    await page.type(page.q('nm-search'), 'someone@new.example')
    expect(page.q('nm-typed')?.textContent).toBe('Email someone@new.example')
    await page.click(page.q('nm-typed'))
    expect(went).toEqual(['/inbox/new-email?to=someone%40new.example'])
    await page.unmount()
  })

  test('someone on Telegram alone is offered their chat, which opens their conversation on it', async () => {
    standInWorker()
    const { page, went } = await openNew()
    await pick(page, 'Maria Lopez')
    expect(page.q('nm-picked')?.textContent).toContain('Maria Lopez')
    expect(waysOn(page)).toEqual([['telegram', 'Telegram']])
    expect(page.q('nm-not')).toBeNull()
    await page.click(page.q('nm-way'))
    expect(went).toEqual(['/inbox/mail%3Ac-tg-maria?thread=t-tg-maria'])
    await page.unmount()
  })

  test('someone with an email address and no Telegram chat is offered email, and told how a Telegram chat begins', async () => {
    standInWorker()
    const { page, went } = await openNew()
    await pick(page, 'Priya')
    expect(waysOn(page).map(([w]) => w)).toEqual(['email'])
    expect(page.q('nm-not')?.textContent).toContain('Start one in Telegram')
    await page.click(page.q('nm-way'))
    expect(went[0]).toStartWith('/inbox/new-email?to=')
    await page.unmount()
  })

  test('someone who texts is offered their text chat, said to be sent from the phone', async () => {
    standInWorker()
    const { page, went } = await openNew()
    await pick(page, '(626) 555-0142')
    expect(waysOn(page)).toEqual([['text', 'Text']])
    expect(page.q('nm-ways')?.textContent).toContain('You send the text from your phone.')
    await page.click(page.q('nm-way'))
    expect(went).toEqual(['/inbox/mail%3Ac-text?thread=t-text-1'])
    await page.unmount()
  })

  test('Change goes back to the people', async () => {
    standInWorker()
    const { page } = await openNew()
    await pick(page, 'Maria Lopez')
    await page.click(page.q('nm-change'))
    expect(page.q('nm-search')).not.toBeNull()
    await page.unmount()
  })
})
