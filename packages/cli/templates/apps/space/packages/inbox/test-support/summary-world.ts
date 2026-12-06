import { expect } from 'bun:test'
import { BRIDGE, harness, TEXTS_BRIDGE } from './harness'
import * as telegram from './telegram'
import * as texts from './texts'

export const T = Date.parse('2026-11-10T12:00:00.000Z')
export const unwrap = <T>(r: { ok: boolean; value?: T }): T => {
  expect(r.ok, JSON.stringify(r)).toBe(true)
  return (r as { value: T }).value
}
export const businessMail = (n: number, from: string, name: string) =>
  `Return-Path: <${from}>\nMIME-Version: 1.0\nFrom: ${name} <${from}>\nDate: Mon, ${10 + n} Aug 2026 13:00:00 -0700\nMessage-ID: <sum${n}@example.org>\nSubject: Matter ${n}\nTo: info@ridgewaycycles.example\nContent-Type: text/plain; charset="UTF-8"\n\nStill waiting on this.\n`

export type H = ReturnType<typeof harness>
export const rows = <R>(h: H, sql: string, ...args: unknown[]): R[] => h.db.query(sql).all(...(args as never[])) as R[]

/** Gmail mail (people, a list sender, a no-reply sender; read and unread; open and archived), Cloudflare mail, a Telegram chat, group and channel, and a text chat and group: every kind the summary folds. */
export async function world() {
  const h = harness({}, { ai: null, readsSummary: true })
  const g = h.google.mailbox
  const senders = [
    'Dana Reyes <dana@harbor.example>',
    'Shop News <news@shop.example>',
    'Bank Alerts <noreply@bank.example>',
  ]
  for (let i = 0; i < 24; i++)
    g.add({
      id: `g${i}`,
      threadId: `t${i % 18}`,
      from: senders[i % 3],
      subject: `Thread ${i % 18}`,
      at: T - i * 60_000,
      labels: i % 5 === 0 ? [] : ['INBOX', ...(i % 2 === 0 ? ['UNREAD'] : [])],
      headers: i % 3 === 1 ? { 'List-Unsubscribe': '<mailto:out@shop.example>' } : {},
    })
  expect((await h.connect()).ok).toBe(true)
  await h.drain()
  for (const [n, from, name] of [
    [1, 'priya@example.org', 'Priya Nair'],
    [2, 'no-reply@alerts.example', 'Alerts'],
  ] as const)
    expect((await h.deliver(businessMail(n, from, name), { from, to: 'info@ridgewaycycles.example' })).entered).toBe(
      'filed',
    )
  await h.drain()
  const ANA = telegram.member('3001', 'Ana Ruiz')
  await h.bridge(
    BRIDGE,
    '/api/push',
    telegram.push(
      [telegram.chat(), telegram.group(), telegram.channel()],
      [
        telegram.message({ id: 1 }),
        telegram.message({ id: 2, at: '2026-11-05T10:05:00Z', out: true, text: 'on it' }),
        telegram.groupMessage({ id: 1, sender: ANA } as never),
        telegram.groupMessage({ id: 2, at: '2026-11-05T10:01:00Z', out: true }),
        telegram.groupMessage({ id: 3, at: '2026-11-05T10:02:00Z', sender: ANA, mentionsMe: true } as never),
        telegram.groupMessage({ id: 1, chatId: '-1009876543', text: 'Incident resolved' }),
      ],
    ),
  )
  await h.texts(
    TEXTS_BRIDGE,
    '/api/push',
    texts.push(
      [texts.person(), texts.group(), texts.shortCode()],
      [
        texts.message({ id: 'm1' }),
        texts.message({ id: 'm2', at: '2026-11-05T10:03:00Z', out: true }),
        texts.groupMessage({ id: 'gm1', sender: texts.ELI }),
        texts.message({ id: 'sc1', chatId: 'c-2002' }),
      ],
    ),
  )
  await h.drain()
  return h
}
