// The live object (the space's ADR 0019): ONE Durable Object per company, named `LIVE_NAME`, holding the one socket of every open team page.
//
// It holds NO STORE. Nothing here is a copy of anything: it knows which people have the space open and, when a store tells it a change has been stored (`tell`), sends each of those people's pages a frame naming the
// part and perhaps the conversation, never what changed (packages/workspace/src/live.ts). The page reads the screens it is showing again, through the Worker, which applies every rule. So a restart of this object, or
// a message lost on the way, costs a page one late read (it reads again on reconnecting, on being shown again and every ten minutes), and never data.
//
// HIBERNATING, as meet's are (packages/meet/src/workspace-do.ts): `acceptWebSocket` hands the socket to the runtime, which keeps it open while the object sleeps, and wakes the object for a message, a close, the
// alarm or a call. An idle page costs nothing; the page's ping is answered by the runtime without waking it. What must outlive a sleep is on the socket (its attachment) and nothing is in a field.
//
// THE SIGN-IN CHECK IS THE ONE PER REQUEST (packages/workspace/docs/adr/0003): the Worker verified the Access assertion on the upgrade request and set the two headers read here; this object trusts them because only the
// Worker reaches it (it is not bound to any other). The socket CLOSES WHEN THE SIGN-IN ENDS: the alarm cuts off every socket whose assertion's expiry has passed (`LIVE_CLOSE_SIGNED_OUT`), and a frame from a page whose
// sign-in has ended is answered the same way.
//
// MACHINES' SOCKETS sit here too, and never hear a page's frame (nor a page a machine's): the Telegram bridge and the texts bridge each hold ONE, opened on their own door and handed here by the inbox's router with the
// bridge's name (the space's ADR 0019, amended). A bridge's socket ends an hour after it opened (`MACHINE_SOCKET_LIFE_MS`; a service token's assertion ends seconds after its request, so it cannot say), when it is closed with
// `LIVE_CLOSE_PROVE_AGAIN` and the bridge connects again at once. When the inbox has stored work a bridge is owed it calls `nudge(machine)` after the write, and the bridge's socket is sent one
// frame with nothing in it; the bridge then asks for its work exactly as it always did. A quiet bridge costs nothing: it hibernates like a page, and its keep-alive ping is answered by the runtime. A new socket of a
// bridge closes that bridge's older ones (a bridge runs in one place).
//
// CLAUDE'S WATCHERS hold a socket of the same kind, opened on Claude's door with Claude's token (the machine `claude`). Every MAIL notice (`tell` with part `mail`) sends each of them one frame with nothing in it,
// and the watcher then reads "what changed since" on its own number (the inbox's ADR 0001 decision 47). There may be several (a session's watch, another's, a test): a new one replaces none, and past
// `CLAUDE_SOCKETS_MAX` the oldest is let go.
//
// Claude's watchers that ran with `--meet` opened their socket asking to hear of Meet too (`MEET_TOPIC`, on the attachment): Meet's Workspace object calls `nudgeMeetWatchers` after it stores a change the watch reports (a message
// for the owner, a send that did not go, a connected chat's state), and those sockets alone are sent the same empty frame. A watcher that did not ask hears nothing new.
//
// Channel guests are not here: they keep their own connection on meet's workspace object, unchanged.

import { DurableObject } from 'cloudflare:workers'
import { isLiveMachine, LIVE_CLOSE_PROVE_AGAIN, LIVE_CLOSE_SIGNED_OUT, liveFrame, machineFrame, parseLiveMessage } from '@space/workspace'
import { type Attached, attachmentOf, audience, isMachine, machineAttachmentOf, machinesOf, meetWatchers, nextExpiry, peopleOpen, signInEnded, socketsToReplace } from './live-sockets'

export class LiveDO extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never)
    // The page's keep-alive ping is answered by the runtime, without waking this object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
  }

  /**
   * The Worker's upgrade request for a page whose sign-in it has checked (src/app.ts, `LIVE_SOCKET_PATH`), or for a bridge whose token the space's door has checked (the inbox's router, `MACHINE_SOCKET_PATH` under the
   * bridge's door). A request that names both a person and a bridge is a page's: the headers a bridge's request carries are the door's alone, set after its check, and a page's request carries the person's.
   */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response('A socket upgrade is needed.', { status: 426 })
    const opened = Date.now()
    const who: Attached | null = attachmentOf(request.headers) ?? machineAttachmentOf(request.headers, opened)
    if (!who) return new Response('Bad request.', { status: 400 })
    // A sign-in that has already ended opens nothing: the alarm only waits for sign-ins that have not.
    if (signInEnded(who, Date.now())) return new Response('Your sign-in ended.', { status: 401 })
    // A bridge runs in one place: its earlier sockets (one that died without saying so) are let go for the new one. Claude's watchers may be several, and only the oldest past the bound are let go.
    if (isMachine(who)) for (const old of socketsToReplace(this.sockets(), who.machine, Date.now())) this.cut(old.socket, 1000, 'Replaced by a newer connection.')
    const { 0: client, 1: server } = new WebSocketPair()
    this.ctx.acceptWebSocket(server)
    server.serializeAttachment(who)
    await this.scheduleExpiry()
    if (isMachine(who)) console.log(`live: the ${who.machine} socket is open; it ends in ${Math.round((who.endsAt - opened) / 1000)} s and it connects again`)
    return new Response(null, { status: 101, webSocket: client })
  }

  /**
   * A store tells this object a change has been stored (an RPC method: the stores call it through their binding). The message is read as untrusted, and the answer is how many pages were told. It never throws:
   * the stores do not wait on it, and a refusal here is a message nobody hears.
   */
  tell(raw: unknown): number {
    const message = parseLiveMessage(raw)
    if (!message) return 0
    const frame = liveFrame(message)
    let told = 0
    for (const ws of audience(this.sockets(), message, Date.now())) {
      try {
        ws.socket.send(frame)
        told++
      } catch {
        // Closing or closed: it will not hear this, and reconnecting reads everything again.
      }
    }
    // A mail notice reaches Claude's watchers too, with a frame that holds nothing: they read "what changed since" on it. Told once whatever the people it names.
    if (message.part === 'mail') this.nudge('claude')
    return told
  }

  /**
   * The inbox has stored work a bridge is owed (an RPC method, like `tell`): the bridge's socket is sent one frame with nothing in it, and the answer is how many sockets were sent it. The name is read as untrusted.
   * It never throws: the inbox does not wait on it, and a nudge nobody hears costs the bridge a late ask (it asks on its own every minute, and every few seconds while its socket is down).
   */
  nudge(raw: unknown): number {
    if (!isLiveMachine(raw)) return 0
    const frame = machineFrame()
    let told = 0
    for (const ws of machinesOf(this.sockets(), raw, Date.now())) {
      try {
        ws.socket.send(frame)
        told++
      } catch {
        // Closing or closed: the bridge asks again when it reconnects.
      }
    }
    return told
  }

  /**
   * Something Claude's watch reports has changed in Meet or in a connected chat (an RPC method, like `nudge`, called by Meet's Workspace object after the change is stored): each watcher of Claude's that asked for Meet
   * (`MEET_TOPIC`, `watch --meet`) is sent one frame with nothing in it and reads Meet's own feed on it. Watchers that asked for mail alone, and every bridge and page, hear nothing. The answer is how many were sent it. It never throws:
   * a nudge nobody hears costs a watcher a late read (it reads Meet on its own every minute as well).
   */
  nudgeMeetWatchers(): number {
    const frame = machineFrame()
    let told = 0
    for (const ws of meetWatchers(this.sockets(), Date.now())) {
      try {
        ws.socket.send(frame)
        told++
      } catch {
        // Closing or closed: the watcher reads again when it reconnects.
      }
    }
    return told
  }

  /** The people with the space open right now, by sign-in address: what meet's nudge rule asks, so a direct message does not become an email while its reader is on any tab. */
  openPeople(): string[] {
    return peopleOpen(this.sockets(), Date.now())
  }

  // A page sends only its ping, which the runtime answers by itself. Anything that does reach here is a page that may have outlived its sign-in: that is all this checks.
  webSocketMessage(ws: WebSocket, _message: string | ArrayBuffer): void {
    const who = ws.deserializeAttachment() as Attached
    if (!signInEnded(who, Date.now())) return
    if (isMachine(who)) this.cut(ws, LIVE_CLOSE_PROVE_AGAIN, 'Present the token again.')
    else this.cut(ws)
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    // A page's socket that closes is the page reading everything again when it returns (src/client/live.ts `LiveShell`), and nothing else here sees it: said once, with the code and nothing of who, so a trace of a quiet install shows whether a page's socket flaps.
    try {
      if (!isMachine(ws.deserializeAttachment() as Attached)) console.log(`live: a page's socket closed with code ${code}`)
    } catch {
      // No attachment to read: nothing to say.
    }
    try {
      ws.close(code === 1005 ? 1000 : code, reason)
    } catch {
      // Already closed.
    }
  }

  webSocketError(ws: WebSocket): void {
    try {
      ws.close(1011, 'error')
    } catch {
      // Already closed.
    }
  }

  /** The alarm: cut off the sockets whose sign-in has ended, and set it again for the next one. */
  async alarm(): Promise<void> {
    const now = Date.now()
    for (const { socket, ...a } of this.sockets()) {
      if (!signInEnded(a as Attached, now)) continue
      // A bridge's hour is up: it is told to present its token again and connects at once. A person's sign-in ended: the page goes quiet.
      if (isMachine(a as Attached)) this.cut(socket, LIVE_CLOSE_PROVE_AGAIN, 'Present the token again.')
      else this.cut(socket)
    }
    await this.scheduleExpiry()
  }

  private cut(ws: WebSocket, code: number = LIVE_CLOSE_SIGNED_OUT, reason = 'Your sign-in ended.'): void {
    try {
      ws.close(code, reason)
    } catch {
      // Already closing.
    }
  }

  private sockets(): (Attached & { socket: WebSocket })[] {
    return this.ctx.getWebSockets().map((socket) => ({ ...(socket.deserializeAttachment() as Attached), socket }))
  }

  private async scheduleExpiry(): Promise<void> {
    const at = nextExpiry(this.sockets(), Date.now())
    if (at !== null) await this.ctx.storage.setAlarm(at)
  }
}
