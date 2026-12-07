/**
 * The Clients part's face for a WAREHOUSE: the whole list, read only, with every field each Client's source sends. It is the other end of the space's reads door (packages/space/src/reads-door.ts), which verified the
 * warehouse's service token and then calls this, so it takes no assertion; it has ONE method, so the token reaches nothing else of the Clients (no write, no single Client, no operator method).
 *
 * It is the inbox face's read made safe to hand out: it answers a new shape with the times as ISO text and without who made or changed a Client or how many times (a warehouse has no use for them), and it asks the
 * store for the list and the source's status, which are reads. It depends on no source: a field a source adds appears in `fields` with no change here.
 */

import { type ClientRead, type ClientsForWarehouse, type ClientsRead, type SpaceReply, answered } from '@space/workspace'
import { guarded, reply } from './reply'
import type { StoreApi } from './store'

export interface WarehouseClientsDeps {
  store: StoreApi
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString())

/** The warehouse's entrypoint, over a store. */
export function createWarehouseClients(deps: WarehouseClientsDeps): ClientsForWarehouse {
  const { store } = deps
  return {
    read: () =>
      guarded('reading the list for a warehouse', async (): Promise<SpaceReply<ClientsRead>> => {
        const list = reply(await store.call('list'))
        if (!list.ok) return list
        const status = reply(await store.call('sourceStatus'))
        if (!status.ok) return status
        const spoke = status.value === null ? null : iso(status.value.lastPushAt)
        const clients = list.value.map(
          (c): ClientRead => ({
            number: c.number,
            name: c.name,
            legalName: c.legalName,
            archived: c.archivedAt !== null,
            source: c.source?.source ?? null,
            sourceId: c.source?.externalId ?? null,
            sourceSpokeAt: c.source === null ? null : spoke,
            goneSince: iso(c.source?.goneSince ?? null),
            updatedAt: new Date(c.updatedAt).toISOString(),
            fields: Object.entries(c.source?.extra ?? {}).map(([name, value]) => ({ name, value })),
          }),
        )
        return answered({
          source:
            status.value === null
              ? null
              : {
                  name: status.value.name,
                  lastPushAt: iso(status.value.lastPushAt),
                  lastSyncAt: iso(status.value.lastSyncAt),
                  syncedCount: status.value.syncedCount,
                },
          clients,
        })
      }),
  }
}
