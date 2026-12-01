// A page opened before a deploy. The Worker names its build on every answer, a page that carries another build finds it is old, says so, and refuses every write with nothing sent, until it is reloaded.
// Why it exists: a tab opened before an apply went on drawing the email reply box over a text chat (and a card that spoke of Telegram) and posting every press to the new Worker.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { resetJwksCache } from '@space/workspace'
import { northfield } from '../../workspace/test/helpers'
import { BUILD_HEADER, isOtherBuild, OUT_OF_DATE_WORDS } from '../src/build-id'
import { forgetOutOfDate, isOutOfDate, noteBuild, read, write, writeForm } from '../src/client/api'
import { OutOfDate } from '../src/client/App'
import { outcomeFromResponse } from '../src/client/compose'
import { NORTHFIELD_TEAM, world } from './world'

type Global = { __SPACE_BUILD__?: string }
const setBuild = (id: string | undefined) => {
  if (id === undefined) delete (globalThis as Global).__SPACE_BUILD__
  else (globalThis as Global).__SPACE_BUILD__ = id
}

beforeAll(() => {
  GlobalRegistrator.register()
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})
beforeEach(() => forgetOutOfDate())
// The state is the module's, which every test file of the run shares: it is put back after each test, so a later file never meets a page that thinks it is old.
afterEach(() => {
  setBuild(undefined)
  forgetOutOfDate()
})

describe('which build an answer names', () => {
  test('another build than the page’s is old; the same, no header, or a page with no id never is', () => {
    expect(isOtherBuild('b2', 'b1')).toBe(true)
    expect(isOtherBuild('b1', 'b1')).toBe(false)
    expect(isOtherBuild(null, 'b1')).toBe(false)
    expect(isOtherBuild('', 'b1')).toBe(false)
    expect(isOtherBuild('b2', '')).toBe(false)
  })
})

describe('the Worker names its build on every answer', () => {
  test('a page, an api answer and a refusal all carry it; with no build id (a test run) none is set', async () => {
    const w = await world(northfield(), NORTHFIELD_TEAM)
    resetJwksCache()
    setBuild('b7')
    const jwt = await w.access.sign({ email: 'tessa@northfield.example' })
    const me = await w.call('/api/me', { jwt })
    expect(me.status).toBe(200)
    expect(me.headers.get(BUILD_HEADER)).toBe('b7')
    expect((await w.call('/api/me', {})).headers.get(BUILD_HEADER)).toBe('b7') // a 401 too
    setBuild(undefined)
    expect((await w.call('/api/me', { jwt })).headers.get(BUILD_HEADER)).toBeNull()
  })
})

describe('a page that finds it is old', () => {
  const real = globalThis.fetch
  let calls: string[] = []
  const answer = (build: string | null, status = 200, body: unknown = { ok: true }) => {
    globalThis.fetch = (async (url: string) => {
      calls.push(String(url))
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...(build !== null && { [BUILD_HEADER]: build }) } })
    }) as typeof fetch
  }
  beforeEach(() => {
    calls = []
  })
  afterEach(() => {
    globalThis.fetch = real
  })

  test('a read that names the same build changes nothing: the page is not old and writes go through', async () => {
    setBuild('b1')
    answer('b1')
    await read('/api/anything')
    expect(isOutOfDate()).toBe(false)
    const sent = await write('/api/email', { text: 'hi' })
    expect(sent).toMatchObject({ status: 200 })
    expect(calls).toEqual(['/api/anything', '/api/email'])
  })

  test('a read that names another build makes the page old, and every write after it is refused with nothing sent, in words the compose already shows', async () => {
    setBuild('b1')
    answer('b2')
    await read('/api/anything')
    expect(isOutOfDate()).toBe(true)
    const before = calls.length
    const refused = await write('/api/email', { text: 'hi' })
    const refusedForm = await writeForm('/api/email/files', { text: 'hi' }, [])
    expect(calls).toHaveLength(before) // no request was made
    for (const got of [refused, refusedForm]) {
      expect(got).toMatchObject({ status: 409 })
      const outcome = outcomeFromResponse(got)
      expect(outcome).toMatchObject({ result: 'failed' })
      expect((outcome as { message: string }).message).toContain(OUT_OF_DATE_WORDS)
      expect((outcome as { message: string }).message).toContain('Nothing was sent.')
    }
  })

  test('a write is not made at all by an old page, and one whose answer names another build says so for the next', async () => {
    setBuild('b1')
    answer('b2')
    expect(await write('/api/email', { text: 'first' })).toMatchObject({ status: 200 }) // the first answer: it was made, and it is what told the page
    expect(isOutOfDate()).toBe(true)
    expect(await write('/api/email', { text: 'second' })).toMatchObject({ status: 409 })
    expect(calls).toEqual(['/api/email'])
  })

  test('the line over the page appears when it learns it is old, with Reload, and not before', async () => {
    setBuild('b1')
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => root.render(<OutOfDate />))
    expect(host.querySelector('[data-testid="out-of-date"]')).toBeNull()
    await act(async () => noteBuild(new Response('', { headers: { [BUILD_HEADER]: 'b2' } })))
    const line = host.querySelector('[data-testid="out-of-date"]')
    expect(line?.textContent).toContain(OUT_OF_DATE_WORDS)
    expect(line?.querySelector('button')?.textContent).toBe('Reload the page')
    await act(async () => root.unmount())
  })
})
