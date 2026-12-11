# A connected chat's wire

The contract between Meet and the **bridge** of one connected chat: a program of the install's own, on a machine of its own, that holds an outside chat service's login for one account and copies that account's rooms and messages into Meet. Nothing here names a service: a second service is a second declared chat and a second bridge speaking this wire, with no change to the space. The parser is `src/chat-wire.ts` (zero dependencies; a bridge's tests and Meet's run the same one) and is the source of truth where this page and it differ.

The decisions behind it are `adr/0010-connected-chats-...md`; the declaration's `connectedChats` and the door's deploy are the company layer's (`packages/workspace/docs/adr/0002`, `0007`, `docs/install.md`).

## The door

- **Path:** the chat's own, `https://<space host><connectedChats[].path>/api/<call>`, a `POST` of one JSON body (`Content-Type: application/json`, at most 2,000,000 bytes). The door admits one thing: the service token made for THIS chat, through the Access application made for this chat. Another chat's token, another door's, a person's and a request with no token are refused.
- **Size:** a body is at most 2,000,000 bytes, and that is the bound a body must be under whatever its counts: the counts below (200 rooms, 500 messages, 40,000 characters of text) are each call's maxima, and 500 messages of 40,000 characters is far over the bytes. A bridge cuts a first copy and a catch-up into pushes whose JSON is under it (413 beyond).
- **Answers:** 200 with a JSON body; 400 not JSON; 401 no token (or one for another application); 403 a person, or a token that is not this chat's; 404 any other path under the chat's door or an unknown call (a chat the install does not declare, or whose switch is off, has no door at all: its path is nobody's and the token gets the 401 or 403 every stranger gets on the host); 405 a known call with another method; 409 the body names another account than the one this chat listens as (nothing is stored); 413 a body over the limit; 422 a wrong shape, the field named in `error`; 423 the chat is paused (nothing is stored); 503 Meet is not connected or could not be reached (repeat the call: a push repeated stores nothing twice).
- **Every answer is `no-store`.**

## The shapes, in words

- **Ids** (`account.id`, a room's `id`, a message's `id`, an author's `id`) are the bridge's own: 1 to 100 of letters, digits and `. _ = ~ -`, never a colon.
- **Times** are ISO 8601 with a zone (`2026-01-05T17:03:09Z`).
- **A room** is `{ id, kind, name, private?, link?, members?, left? }`. `kind` is `channel`, `group` or `direct`. `private` is the service's own word for the room and is shown, never used to decide who sees it in Meet. `link` is where the room opens at the service (https only, at most 500 characters). `members` are the others in it as the service lists them (at most 256, each `{ id, name }`). `left` is when the account left it.
- **A message** is `{ roomId, id, at, author, text, threadOf?, alsoInRoom?, editedAt?, file?, key? }`. `author` is `{ id, name, kind, external? }`; `kind` is `person`, `bot` or `service`, and `external` says the author is from another organisation than the account's. `text` is plain, at most 40,000 characters, mentions written as `@Name`. `threadOf` is the first message of the thread the message answers (a reply to a reply names the thread's first). `alsoInRoom` is a reply the service also shows in the room. `file` is a label only in this version: `{ kind, name? }`. `key` is the repeat key of a send the space offered: the bridge puts it on its own copy of the message that send made, and the space matches the copy to the send (one line, never two). A message that is not a copy of a send has none.
- **A name is a label and never an identity**, so a bad one is mended (control characters become spaces, white space collapses, cut at 200 characters) and not refused.
- **Unknown fields are dropped, not refused.** A wrong shape is refused whole with the field named.
- **Every message's room is described in the same push's `rooms`**; Meet keeps no description between pushes.

## The calls

### `push`

`{ account: { id }, history, rooms: [...], messages: [...] }`, at most 200 rooms and 500 messages. A first copy and a catch-up are sent in many pushes, oldest first.

`history: true` is a copy of the past: the messages are stored **read** for the people on the room (never past a live message they have not read), and the push writes one change per room, none per message. Anything that may be news is pushed with `history: false`. A room arrives **Private**, with the person the chat listens as on it (and, on a channel, the people the install names for the chat); a direct message or a group chat never has anyone else on it. Meet's Private and Open of a room are never set by a push.

Answers `{ stored, repeated, skipped }`. A message the space already holds (by room and id) is `repeated`; a push repeated after a timeout stores nothing twice.

### `events`

`{ account, edits: [{ roomId, id, text, at }], deletions: [{ roomId, ids, at }], rooms? }`, at most 500 of each; a deletion names 1 to 100 ids. An edit replaces the words and says so; a deletion removes the words and keeps the line, so a thread still has its first message. `rooms` are rooms that changed (a name, a link, left). Answers `{ edited, deleted, unknown }`; `unknown` counts what named a room or message the space does not hold (older than the first copy) or one already deleted.

### `work`

`{ account, sends?, newest? }`, the heartbeat: asked about every few seconds while the socket is down and about once a minute while it is up. The space records that the bridge checked in (at most once a minute). Answers `{ paused, newest?, owed }`. `paused` says the chat is paused: the bridge stops copying and asks again (a resume nudges its socket). `newest` (only when asked for) is, per room id, the newest message held `{ id, at }`, which is what a reconnect's catch-up compares the service's own listing against. `owed` is what the space owes the bridge: the sends a person pressed that this bridge has not been offered, at most 5 a call, each `{ kind: "send", id, key, roomId, threadOf?, text }` (`id` is the space's number for the send, `key` its repeat key, `threadOf` the service's id of the first message of the thread it answers, `text` at most 4,000 characters, plain). Only a call that says `sends: true` is offered any, and never while the chat is paused. **A send is offered once.** Whatever becomes of that offer (the answer is lost, the bridge restarts mid-send), the space never offers the same send again; a send with no outcome is shown to the person as "check <service>" and only the person settles it. The bridge must refuse a key it has already begun (it does) and post it once.

### `outcomes`

`{ account, outcomes: [{ kind: "send", id, key, ok: true, messageId, at } | { kind: "send", id, key, ok: false, reason }] }`, at most 100; `reason` is a short code (letters, digits, spaces and `_ ( ) . : -`, at most 120), never a message's words. An outcome settles a send only if it names a send of this chat by both `id` and `key` that was offered; anything else counts as `unknown` and changes nothing. `ok: true` says the service made the message (its id and time): the person's line takes them and is the service's own line. `ok: false` says the bridge is certain nothing was made (the service refused, or the bridge never began it): the line says "did not send", with words the space chooses from the code (`BAD_TEXT`, `UNKNOWN_ROOM`, `UNKNOWN_THREAD`, `TOO_LATE`, a status such as `HTTP_429`; any other code reads as "did not take it"), never the bridge's own. **No answer is not a refusal:** a bridge that does not know whether a send went answers nothing for it. What is already known is not undone by a later answer: a send the copy settled, or the person said went, is not failed by a later `ok: false`; a late `ok: true` for a send the person called failed is the truth and is taken. Answers `{ settled, unknown }`.

### `status`

`{ account, state, since?, reason? }`: what the bridge says of itself, shown on the chat's card in Settings. `state` is `live`, `catching-up`, `signed-out` (the service ended the bridge's sign-in; only a person can sign in again) or `service-unreachable` (requires `since`). `reason` is a short code, never a message's words. Answers `{ state }`.

## The held socket

`GET <door>/api/socket` with an upgrade: the one connection the bridge holds, handed to the space's live object as the machine `chat:<id>`. It carries no data and no call. The space sends it one frame, `{"t":"nudge"}`, when it has something the bridge should ask for (a chat turned back on from pause), and the bridge then asks `work` as it always does. The socket ends after an hour (close code 4402, "present the token again") and the bridge connects again, presenting its token, so a revoked token loses it within the hour. Without it the bridge asks every few seconds.

## What this contract does not carry yet

- **Edits, deletes and files from the space.** The space sends words only (at most 4,000 characters, one level of thread). It does not edit, delete or send files at the service.
- **Files.** A message that carries a file carries its label; the bytes are not copied.
- **A time limit on the bridge's side.** The bridge MUST refuse a send that was offered more than four minutes ago, answering `ok: false` with `TOO_LATE` (which reads as did not send), so a send is never made long after the person pressed it. The space offers a send within five minutes of the press or fails it itself ("It was not taken up in time"), and a send offered and not answered for ten minutes is shown as "check <service>".
