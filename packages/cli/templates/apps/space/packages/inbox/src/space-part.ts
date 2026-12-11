// The inbox's part of the space, as the space's Worker holds it (the company layer's ADR 0003).
//
// One value with two faces: the methods of `InboxForSpace` (src/space.ts), called in-process with the person the space's check named, and `claude`, which hands a request on Claude's door to
// the inbox's own router (src/app.ts) for the service token the space's check verified. Both run over the Durable Object the Worker binds, whoever owns its class at the moment: the inbox's Worker
// before the transfer, the space's after, and the code is the same file (src/durable.ts).
//
// Nothing here imports the Workers runtime, so `bun test` drives it.

import {
  answered,
  type CalendarForInbox,
  type ClientsForInbox,
  failed,
  type InboxForSpace,
  type KnowledgeForInbox,
  type LiveBinding,
  type MeetForClaude,
  refused,
  type SpaceReply,
} from '@space/workspace'
import { type Env as AppEnv, createApp, type ServiceIdentity } from './app'
import { createSpaceInbox } from './space'
import { receiveLeadFromSource } from './space-leads'
import type { LeadReceived, LeadRequest } from './store/leads'
import type { SentLogPage, SentLogQuery } from './store/sent-log'
import { type InboxEnv, objectFor, storeFor } from './store-access'
import { createTelegramApp } from './telegram/app'
import { createTextsApp } from './texts/app'
import { bundledInstall, type Install } from './workspace'

/**
 * What the part reads of a Worker: the store's Durable Object namespace, the Clients part's inbox face (asked in-process, never a service binding), the Google client's id (for Connect Gmail's
 * sign-in address) and Claude's token id (which the router admits as the agent). The space maps its own names onto these (src/parts.ts); `INBOX` is the same name in both Workers.
 */
export interface InboxPartEnv extends InboxEnv {
  /** The Clients part's inbox face (packages/clients `createInboxClients`): the list and one Client, asked in-process in the space's Worker. Absent where its store is not bound; Clients then show by number and a link is refused. */
  clients?: ClientsForInbox
  INBOX_GOOGLE_CLIENT_ID?: string
  /** The Access client id of Claude's service token (a var; an id is not a credential). Unset, the router admits nobody on Claude's door. */
  INBOX_ACCESS_CLIENT_ID?: string
  /** The Access client id of the Telegram bridge's service token (a var). Unset, the bridge's router admits nobody. */
  TELEGRAM_ACCESS_CLIENT_ID?: string
  /** The Access client id of the texts bridge's service token (a var). Unset, the texts bridge's router admits nobody. */
  TEXTS_ACCESS_CLIENT_ID?: string
  /** The company's one live object (`LIVE`): each bridge's door hands its socket to it (the space's ADR 0019, amended). Absent, a bridge's socket is a 503 and the bridge asks every few seconds. */
  LIVE?: LiveBinding
  /**
   * The knowledge app as Claude's `knowledge` and `propose-knowledge` are handed on to it (src/app.ts): in the space, the knowledge store asked in-process (packages/space/src/parts.ts), never a
   * service binding. Absent, those two routes answer that the knowledge app is not reached.
   */
  knowledge?: KnowledgeForInbox
  /**
   * The calendar as Claude's script is handed on to it (src/app.ts, the routes under `/api/calendar/`): in the space, the calendar's inbox face over its store, asked in-process (packages/space/src/parts.ts), never a service binding. It
   * reads the free time from the store and makes, moves and cancels events at Google, and it is reached from nowhere but Claude's door, after the router has checked the owner's switch and instruction (the space's ADR 0023). Absent, those routes
   * answer that the calendar is not connected.
   */
  calendar?: CalendarForInbox
  /**
   * Meet as Claude's script is handed on to it (src/app.ts, the routes under `/api/meet/`): in the space, meet's face for Claude's door over its Workspace object, asked in-process (packages/space/src/parts.ts). It names the owner itself, so
   * no caller can name another person; it reads what the owner may read and leaves and sends a draft in a connected chat that listens as the owner, and it is reached from nowhere but Claude's door, after the router has checked the owner's
   * switch and instruction for a send (the space's ADR 0027). Absent, those routes answer that chat is not connected.
   */
  meet?: MeetForClaude
}

export interface InboxPart extends InboxForSpace {
  /**
   * A request on Claude's door, at the inbox's own `/api/...` path and without the cookie, with the service token the space's check verified (the agent application's audience, a token only).
   * The router admits Claude's token by its id and nobody else, serves `/api/` and nothing else, and has no push hostname and no dev identity.
   */
  claude(request: Request, who: ServiceIdentity): Promise<Response>
  /**
   * A request on the Telegram bridge's door, at the inbox's own `/api/...` path and without the cookie, with the service token the space's check verified (the bridge application's
   * audience, a token only). The router admits the bridge's token by its id (`TELEGRAM_ACCESS_CLIENT_ID`) and nobody else, Claude's included, and serves five calls (src/telegram/app.ts).
   */
  telegram(request: Request, who: ServiceIdentity): Promise<Response>
  /**
   * A request on the texts bridge's door, shaped like the Telegram bridge's and held apart from it: at the inbox's own `/api/...` path and without the cookie, with the service token the space's check verified for the
   * texts application's audience. The router admits that token by its id (`TEXTS_ACCESS_CLIENT_ID`) and nobody else (Claude's and the Telegram bridge's included), and serves five calls (src/texts/app.ts).
   */
  texts(request: Request, who: ServiceIdentity): Promise<Response>
  /**
   * A request the company's site sent through the space's leads door (packages/space/src/leads-door.ts), after the door verified the site's token: checked against the install, stored (src/space-leads.ts
   * `receiveLeadFromSource`) and, when it is a new lead or one more request on an open one, told to the devices of the leads' people. A repeat changes nothing and tells nobody.
   */
  leadFromSource(request: LeadFromSource): Promise<SpaceReply<{ leadId: string; outcome: LeadReceived['outcome'] }>>
  /**
   * The sent log for the space's reads door (packages/space/src/reads-door.ts), after the door verified the reads token: one entry per message the space sent, with when, the channel, whether it went at a set time and
   * whether it opened its chat, and no text, address, name or id of a person (src/store/sent-log.ts). Reads the audit and changes nothing.
   */
  sentLog(query: SentLogQuery): Promise<SpaceReply<SentLogPage>>
}

/** What the leads door hands the part: the site's request, its fields not yet checked. */
export type LeadFromSource = Omit<LeadRequest, 'fields' | 'source'> & { fields: unknown }

/**
 * The part, made once per Worker `createApp`: the router inside it is built on first use and kept. `install` is the company the space serves, the one its sign-in check names people from;
 * omitted, the bundle's (`@inbox/declaration`), which is the same file in a deployed Worker.
 */
export function createInboxPartFactory(install: Install = bundledInstall): (env: InboxPartEnv) => InboxPart {
  const named = new WeakMap<Request, ServiceIdentity>()
  let router: ReturnType<typeof createApp> | undefined
  const claudeRouter = () =>
    (router ??= createApp({ store: (env) => storeFor(env), install, named: (req) => named.get(req) ?? null }))
  let telegramRouter: ReturnType<typeof createTelegramApp> | undefined
  const bridgeRouter = () =>
    (telegramRouter ??= createTelegramApp({
      store: (env) => storeFor(env as InboxEnv),
      named: (req) => named.get(req) ?? null,
    }))
  let textsRouter: ReturnType<typeof createTextsApp> | undefined
  const textsBridgeRouter = () =>
    (textsRouter ??= createTextsApp({
      store: (env) => storeFor(env as InboxEnv),
      named: (req) => named.get(req) ?? null,
    }))
  return (env) => {
    const store = storeFor(env)
    return {
      ...createSpaceInbox({
        store,
        install,
        clients: env.clients,
        googleClientId: env.INBOX_GOOGLE_CLIENT_ID,
        object: () => objectFor(env),
      }),
      // The five busiest reads go to the object whole, one call each (src/space-reads.ts): each was a chain of round trips from here. The same part's rules run there, over the same store.
      people: (...a) => store.call('readPeople', ...a),
      navigation: (...a) => store.call('readNavigation', ...a),
      messagesWith: (...a) => store.call('readMessagesWith', ...a),
      drafts: (...a) => store.call('readDrafts', ...a),
      search: (...a) => store.call('readSearch', ...a),
      claude: (request, who) => {
        named.set(request, who)
        // The router is given what it reads and nothing else of the Worker's environment.
        const routerEnv: AppEnv = {
          INBOX: env.INBOX,
          ...(env.LIVE !== undefined && { LIVE: env.LIVE }),
          ...(env.clients && { CLIENT_LIST: env.clients }),
          ...(env.INBOX_ACCESS_CLIENT_ID !== undefined && { INBOX_ACCESS_CLIENT_ID: env.INBOX_ACCESS_CLIENT_ID }),
          ...(env.knowledge && { KNOWLEDGE: env.knowledge }),
          ...(env.calendar && { CALENDAR: env.calendar }),
          ...(env.meet && { MEET: env.meet }),
        }
        return Promise.resolve(claudeRouter().fetch(request, routerEnv))
      },
      leadFromSource: async (request) => {
        const door = install.leadsDoor()
        const leads = install.has('leads') ? install.leads() : null
        if (door === null || leads === null) return refused('not-found', 'This space takes no leads from a site.')
        const got = await receiveLeadFromSource({ store, install }, { ...request, source: door.source })
        if (!got.ok) return got
        const { lead, outcome } = got.value
        // A repeat tells nobody, and nor does a lead carried over from the site's own records (it carries its stage): it is a copy, not a new request.
        if (outcome !== 'repeat' && request.stage === undefined) {
          const field = leads.notify.field === null ? undefined : lead.fields[leads.notify.field]
          try {
            await store.call('notifyLead', {
              leadId: lead.id,
              requests: lead.requests,
              mailboxId: await store.call('leadsMailboxId', leads.mailbox),
              title: leads.notify.title,
              body: field === undefined ? lead.name : `${lead.name}, ${field}`,
              at: lead.lastRequestAt,
            })
          } catch (error) {
            // The lead is stored; a notification that could not be handed on never undoes that or fails the site's send.
            console.error('leads door: the notification failed', error)
          }
        }
        return answered({ leadId: lead.id, outcome })
      },
      sentLog: async (query) => {
        try {
          return answered(await store.call('sentLog', query))
        } catch (error) {
          // A fault is told as one and never shown: the reads door answers a sentence, and the Worker's tail has the rest.
          console.error('sent log: could not be read', error)
          return failed('The sent log could not be read.')
        }
      },
      texts: (request, who) => {
        // The texts bridge is a switch of its own: an install without it has no bridge, whatever token reaches here.
        if (!install.has('texts')) return Promise.resolve(Response.json({ error: 'Not found' }, { status: 404 }))
        named.set(request, who)
        return Promise.resolve(
          textsBridgeRouter().fetch(request, {
            INBOX: env.INBOX,
            ...(env.LIVE !== undefined && { LIVE: env.LIVE }),
            ...(env.TEXTS_ACCESS_CLIENT_ID !== undefined && { TEXTS_ACCESS_CLIENT_ID: env.TEXTS_ACCESS_CLIENT_ID }),
          } as never),
        )
      },
      telegram: (request, who) => {
        // The bridge is a switch: an install without it has no bridge, whatever token reaches here.
        if (!install.has('telegram')) return Promise.resolve(Response.json({ error: 'Not found' }, { status: 404 }))
        named.set(request, who)
        // The bridge's router reads one var and the store; nothing else of the Worker's environment reaches it.
        return Promise.resolve(
          bridgeRouter().fetch(request, {
            INBOX: env.INBOX,
            ...(env.LIVE !== undefined && { LIVE: env.LIVE }),
            ...(env.TELEGRAM_ACCESS_CLIENT_ID !== undefined && {
              TELEGRAM_ACCESS_CLIENT_ID: env.TELEGRAM_ACCESS_CLIENT_ID,
            }),
          } as never),
        )
      },
    }
  }
}
