import { describe, expect, test } from 'bun:test'
import type { TextsChat } from '../src/texts/wire'
import { AGENT, harness, TEXTS_BRIDGE } from '../test-support/harness'
import { OWNER_EMAIL } from '../test-support/owner'
import { ELI, group, groupMessage, MINA, named, person, push } from '../test-support/texts'

/**
 * A GROUP SHOWS THE SPACE'S NAMES. A group the phone named by listing its members ("Eli Park, (555) 555-0125, (555) 555-0126": a number for each member the phone has no name for) is shown with each member under the name
 * of their contact in the space, and each row a member wrote is headed by that name: when the group arrives, and after the owner renames a contact (past rows and the title follow), for a member who wrote and for one who
 * did not. A group name the phone was given, or the owner set, stays. The seam is the one `texts-groups.test.ts` uses: the bridge's door over the real store on a real SQLite; a rename is the store's own.
 */

type H = ReturnType<typeof harness>

const G = 'g-9001'
const MINA_ADDR = MINA.address as string
const ELI_ADDR = ELI.address as string
const ZED = '+15555550126'
const LISTED = 'Eli Park, (555) 555-0125, (555) 555-0126'
const ELI_ROW = { ...ELI }
const MINA_UNNAMED = { address: MINA_ADDR, name: '' }

const feed = async (h: H, body: unknown) => (await h.texts(TEXTS_BRIDGE, '/api/push', body)).json
const rows = <T>(h: H, sql: string): T[] => h.db.query(sql).all() as T[]
const contactId = (h: H, address: string) =>
  (
    rows<{ id: string }>(
      h,
      `SELECT contact_id AS id FROM identity WHERE kind = 'sms' AND address = '${address}'`,
    )[0] as { id: string }
  ).id
const headers = (h: H) =>
  rows<{ from_header: string }>(
    h,
    `SELECT m.from_header FROM message m JOIN conversation c ON c.id = m.conversation_id WHERE c.text_chat_id = '${G}' ORDER BY m.rowid`,
  ).map((r) => r.from_header)
const title = async (h: H) => {
  const q = (await h.request(AGENT, 'GET', '/api/queue?filter=inbox')).json
  return (q.rows as { title: string }[]).map((r) => r.title)
}
const rename = (h: H, address: string, name: string) => {
  const r = h.inbox.renameContact(contactId(h, address), name, OWNER_EMAIL)
  expect(r.ok, JSON.stringify(r)).toBe(true)
}
const listed = (over: Partial<TextsChat> = {}): TextsChat => ({ ...group({ name: LISTED }), ...over })

/** A group listed as the phone lists it, in which Eli and Mina wrote (Mina is known to the phone by her number only). */
async function listedGroup(h: H) {
  await feed(
    h,
    push(
      [listed()],
      [
        groupMessage({ id: 'g1', sender: ELI_ROW, at: '2026-11-05T10:00:00Z' }),
        groupMessage({ id: 'g2', sender: MINA_UNNAMED, at: '2026-11-05T10:01:00Z' }),
      ],
    ),
  )
}

describe('a group the phone named by listing its members', () => {
  test('arrives with each member under the name of their contact where the space has one', async () => {
    const h = harness()
    await feed(
      h,
      push(
        [person({ id: 'c-3003', name: 'Zed Ray', address: ZED })],
        [{ chatId: 'c-3003', id: 'm1', at: '2026-11-05T09:00:00Z', out: false, read: false, text: 'hi' }],
      ),
    )
    await listedGroup(h)
    expect(await title(h)).toContain('Eli Park, (555) 555-0125, Zed Ray')
  })

  test('follows a rename of a member who wrote, in the title and in every row they wrote, past and new', async () => {
    const h = harness()
    await listedGroup(h)
    expect(headers(h)).toEqual(['Eli Park', MINA_ADDR])
    rename(h, MINA_ADDR, 'Mina C')
    expect(headers(h)).toEqual(['Eli Park', 'Mina C'])
    expect(await title(h)).toContain('Eli Park, Mina C, (555) 555-0126')
    // A new text from her is headed by the contact's name, and so is one from a number that gives a different name.
    await feed(
      h,
      push(
        [listed()],
        [
          groupMessage({
            id: 'g3',
            sender: { address: MINA_ADDR, name: 'Someone Else' },
            at: '2026-11-05T10:02:00Z',
          }),
        ],
      ),
    )
    expect(headers(h)).toEqual(['Eli Park', 'Mina C', 'Mina C'])
  })

  test('a name the phone gave a member is followed too, by the rows that member wrote', async () => {
    const h = harness()
    await listedGroup(h)
    rename(h, ELI_ADDR, 'Eli')
    expect(headers(h)).toEqual(['Eli', MINA_ADDR])
    expect(await title(h)).toContain('Eli, (555) 555-0125, (555) 555-0126')
  })

  test('follows a rename of a member who never wrote, by the number the title shows', async () => {
    const h = harness()
    await listedGroup(h)
    await feed(
      h,
      push(
        [person({ id: 'c-3003', name: '', address: ZED })],
        [{ chatId: 'c-3003', id: 'm1', at: '2026-11-05T09:00:00Z', out: false, read: false, text: 'hi' }],
      ),
    )
    rename(h, ZED, 'Zed')
    expect(await title(h)).toContain('Eli Park, (555) 555-0125, Zed')
  })

  test('a contact still named by its number leaves the number, and a name that is not a number is never a part to follow', async () => {
    const h = harness()
    await listedGroup(h)
    rename(h, MINA_ADDR, '(555) 555-0125')
    expect(await title(h)).toContain(LISTED)
    expect(headers(h)).toEqual(['Eli Park', MINA_ADDR])
  })
})

describe('a group named by a name', () => {
  test('keeps its name, while the rows its members wrote follow their contacts', async () => {
    const h = harness()
    await feed(h, push([group()], [groupMessage({ id: 'g1', sender: ELI, at: '2026-11-05T10:00:00Z' })]))
    rename(h, ELI_ADDR, 'Eli')
    expect(await title(h)).toEqual(['Book club'])
    expect(headers(h)).toEqual(['Eli'])
  })

  test('a title the owner gave a listed group stays after a rename', async () => {
    const h = harness()
    await listedGroup(h)
    const groupContact = (
      rows<{ id: string }>(h, `SELECT id FROM contact WHERE name = '${LISTED}'`)[0] as { id: string }
    ).id
    expect(h.inbox.renameContact(groupContact, 'Our club', OWNER_EMAIL).ok).toBe(true)
    rename(h, MINA_ADDR, 'Mina C')
    expect(await title(h)).toEqual(['Our club'])
  })
})

describe('a group stored before its title followed the contacts', () => {
  test('is set right once, on the first start, and then left alone', async () => {
    const h = harness()
    await listedGroup(h)
    // What a store held before this: the contact renamed, nothing following it.
    h.db.run(`UPDATE contact SET name = 'Mina C' WHERE id = '${contactId(h, MINA_ADDR)}'`)
    h.db.run(`DELETE FROM setting WHERE key = 'text_groups_healed'`)
    expect(headers(h)).toEqual(['Eli Park', MINA_ADDR])
    expect(h.inbox.healTextGroups()).toBe(1)
    expect(headers(h)).toEqual(['Eli Park', 'Mina C'])
    expect(await title(h)).toContain('Eli Park, Mina C, (555) 555-0126')
    h.db.run(`UPDATE contact SET name = 'Mina D' WHERE id = '${contactId(h, MINA_ADDR)}'`)
    expect(h.inbox.healTextGroups()).toBe(0)
    expect(headers(h)).toEqual(['Eli Park', 'Mina C'])
  })
})

const A1 = '+15555550131'
const A2 = '+15555550132'
const BEN = '+15555550133'
const direct = (chatId: string, id: string, at: string) => ({ chatId, id, at, out: false, read: false, text: 'hi' })

/** Two people both known as "Ana" (A1 and A2); the group "Ana, Ben" has A2, who never wrote there, and Ben, who did. */
async function twoAnas(h: H) {
  await feed(h, push([person({ id: 'c-1', name: 'Ana', address: A1 })], [direct('c-1', 'm1', '2026-11-05T09:00:00Z')]))
  await feed(h, push([person({ id: 'c-2', name: 'Ana', address: A2 })], [direct('c-2', 'm2', '2026-11-05T09:01:00Z')]))
  await feed(
    h,
    push(
      [
        {
          id: 'g-2',
          kind: 'group',
          name: 'Ana, Ben',
          members: [
            { address: A2, name: 'Ana' },
            { address: BEN, name: 'Ben' },
          ],
        },
      ],
      [groupMessage({ chatId: 'g-2', id: 'g1', sender: { address: BEN, name: 'Ben' }, at: '2026-11-05T10:00:00Z' })],
    ),
  )
}

describe('a name two people share is taken only for the member of that group', () => {
  test('renaming another person called the same does not rewrite the group', async () => {
    const h = harness()
    await twoAnas(h)
    expect(await title(h)).toContain('Ana, Ben')
    rename(h, A1, 'Ana Lee')
    expect(await title(h)).toContain('Ana, Ben')
  })

  test('nor does a merge of another person called the same', async () => {
    const h = harness()
    await twoAnas(h)
    await feed(
      h,
      push([person({ id: 'c-4', name: 'Cy', address: ZED })], [direct('c-4', 'm3', '2026-11-05T09:02:00Z')]),
    )
    const merged = h.inbox.mergeContacts(contactId(h, A1), contactId(h, ZED), OWNER_EMAIL)
    expect(merged.ok, JSON.stringify(merged)).toBe(true)
    expect(await title(h)).toContain('Ana, Ben')
  })
})

describe('a group named by hand, or by a contact with no number', () => {
  test('a title the owner gave that reads like a list is not rewritten by a member’s rename', async () => {
    const h = harness()
    await feed(
      h,
      push(
        [
          {
            id: 'g-3',
            kind: 'group',
            name: 'Family',
            members: [
              { address: A1, name: 'Mom' },
              { address: A2, name: 'Dad' },
            ],
          },
        ],
        [
          groupMessage({ chatId: 'g-3', id: 'g1', sender: { address: A1, name: 'Mom' }, at: '2026-11-05T10:00:00Z' }),
          groupMessage({ chatId: 'g-3', id: 'g2', sender: { address: A2, name: 'Dad' }, at: '2026-11-05T10:01:00Z' }),
        ],
      ),
    )
    const family = (rows<{ id: string }>(h, `SELECT id FROM contact WHERE name = 'Family'`)[0] as { id: string }).id
    expect(h.inbox.renameContact(family, 'Mom, Dad', OWNER_EMAIL).ok).toBe(true)
    rename(h, A1, 'Mother')
    expect(await title(h)).toContain('Mom, Dad')
  })

  test('the rename of a contact with no number leaves every group as it is', async () => {
    const h = harness()
    await listedGroup(h)
    await feed(h, push([named()], [direct('c-6601', 'm1', '2026-11-05T09:00:00Z')]))
    const sender = (rows<{ id: string }>(h, "SELECT id FROM contact WHERE name = 'Example Bank'")[0] as { id: string })
      .id
    expect(h.inbox.renameContact(sender, 'Example Bank 2', OWNER_EMAIL).ok).toBe(true)
    expect(await title(h)).toContain(LISTED)
    expect(headers(h)).toEqual(['Eli Park', MINA_ADDR])
  })
})

describe('a name the phone gives a number later', () => {
  test('is shown by a group that listed the number', async () => {
    const h = harness()
    await listedGroup(h)
    await feed(
      h,
      push(
        [person({ id: 'c-3003', name: 'Mina Cho', address: MINA_ADDR })],
        [direct('c-3003', 'm1', '2026-11-05T09:00:00Z')],
      ),
    )
    expect(headers(h)).toEqual(['Eli Park', 'Mina Cho'])
    expect(await title(h)).toContain('Eli Park, Mina Cho, (555) 555-0126')
  })
})

describe('a merge undone', () => {
  test('puts the group back under the names the two contacts had', async () => {
    const h = harness()
    await listedGroup(h)
    await feed(
      h,
      push([person({ id: 'c-3003', name: 'Zed Ray', address: A1 })], [direct('c-3003', 'm1', '2026-11-05T09:00:00Z')]),
    )
    const merged = h.inbox.mergeContacts(contactId(h, A1), contactId(h, ELI_ADDR), OWNER_EMAIL)
    expect(merged.ok, JSON.stringify(merged)).toBe(true)
    expect(headers(h)).toEqual(['Zed Ray', MINA_ADDR])
    expect(await title(h)).toContain('Zed Ray, (555) 555-0125, (555) 555-0126')
    const undone = h.inbox.undoMerge((merged as { value: { mergeId: number } }).value.mergeId, OWNER_EMAIL)
    expect(undone.ok, JSON.stringify(undone)).toBe(true)
    expect(headers(h)).toEqual(['Eli Park', MINA_ADDR])
    expect(await title(h)).toContain(LISTED)
  })
})
