# The texts bridge's wire

The contract between the inbox and the **texts bridge**, a program on a machine of the install's own that is paired with the owner's phone (as Messages for web is) and pushes the owner's texts to the inbox. The contract is owned by the inbox: its types and its bounded parser are `src/texts/wire.ts` (zero dependencies, no I/O), and that file is the source of truth where this page and the code differ. The bridge restates the types in its own language and a test of the install's runs the bridge's recorded requests through the inbox's parser, so the two cannot drift.

The decisions behind it are ADR 0001 decision 36 (`adr/0001-the-inbox-is-its-own-worker-over-gmail.md`); the door's deploy and hand tests are `runbooks/inbox-texts-bridge.md`.

## The door

- **Path:** `https://<space host>/agent/texts/api/<call>`, a `POST` of one JSON body (`Content-Type: application/json`, at most 2,000,000 bytes). The door admits one thing: the bridge's service token, sent as the two headers `CF-Access-Client-Id` and `CF-Access-Client-Secret`. Claude's token and the Telegram bridge's token are refused there (403) and this one is refused on theirs.
- **Answers:** 200 with a JSON body; 400 a body that is not JSON; 401 no token (or the token of another door); 403 the wrong token, a person, or a cross-site request; 404 any other path or method, or the `texts` switch off for the install; 409 the bridge's account id is not the one this inbox holds (nothing stored); 422 a body the parser refused, with `{ "error": "<which field and what it wants>" }`.
- **Every answer is `no-store`** and is never framed.

## The shapes, in words

- **Ids** (`account.id`, a chat's `id`, a message's `id`) are the bridge's own: 1 to 100 of letters, digits and `. _ = ~ -`, **never a colon** (the inbox's key for a message is `<chat id>:<message id>`). If the phone's id holds anything else, the bridge encodes it the same way every time (base64url without padding is fine) and uses that everywhere. `account.id` names the paired phone and never changes: the inbox holds ONE texts account and answers 409 to another.
- **Times** are ISO 8601 with a zone (`2026-01-05T17:03:09Z`). The inbox stores them in UTC.
- **A chat** is `{ id, kind, name, address?, members? }`. `kind` is `person`, `short-code`, `named-sender`, `business` or `group`. `name` is as the phone names the chat (may be empty; control characters become spaces and a name over 200 characters is cut, never refused, because a name is a label and not an identity). `address` is the other side's identity and its spelling depends on the kind: a `person`'s E.164 number (`+15555550123`: a plus, 7 to 15 digits, the first not 0; a number the bridge cannot put in E.164 is not a person, it goes as a `named-sender` with the digits as the name), a `short-code`'s digits (3 to 8, no plus), a `named-sender`'s name as the phone has it, a `business` chat's id; a `group` has none (its `members`, when given, are the others in it, `{ address?, name }` each, and name the group when the phone gives it no name). Every kind but `person` and `group` is an **automated sender**: the inbox files it under Bulk and never joins it to a person. A business that texts from an ordinary number cannot be told from a person and is a `person`.
- **A message** is `{ chatId, id, at, out, text, read, sender?, key?, file? }`. `out` is the owner's own text (sent from their phone or another device); `text` is plain, at most 20,000 characters, and a message with no words carries a bracketed label (`[Photo]`, `[Voice note]`, `[Video]`, `[File]`, `[Contact]`, `[Location]`). `file` (decision 39) says what the message's file is: `{ kind, size?, mime?, seconds? }`, kind `photo` (jpeg, png, webp, gif), `voice` (audio), `video`, `image` (a picture the inbox saves and does not draw: heic, heif) or `file` (anything else), `size` and `mime` as the phone declared them (hints: the bytes decide what a file is), never a name. A message with several files carries the first that is copied; the label of a file the space will show is left out of `text` when the message has words (`hi` and a photo is `text: "hi"`), and a message that is only the file keeps its label (`[Photo]`). `read` is the phone's state (an `out` message is read). `sender` is `{ address?, name }`: for a message in a group it is who wrote it (the inbox files the message under the person of that number, the same person as their one-to-one chat, made when new and named as the phone names them; one with no number is filed under the group itself), and it is ignored in any other chat (the inbox takes the sender from the chat there). `key` (optional, the owner's own texts only) is the temporary id the phone gives its copy of a message it was asked to send, which for a send the space offered is that send's `key` (a lower-case UUID); a key that is not that shape, or on a text from the other side, is dropped.
- **Nothing is kept out for its kind.** A business sender's text and a sign-in code are pushed like any other. The one exclusion is the **left-out list**, which the bridge drops at its own edge on every path (the fill, the catch-up, the live stream) and which the inbox refuses again.
- **Unknown fields are dropped, not refused**, so a bridge may send more than the inbox reads yet. A wrong shape is refused whole with the field named.

## The calls

Five of JSON (`push`, `events`, `work`, `outcomes`, `status`) and, since decision 39, two that carry a file (`media`, `picture`).

### `push`

The messages, with the chats they are in. Every message's chat must be described in the same push's `chats` (the inbox does not keep a chat's description between pushes). At most 500 messages and 200 chats; a fill is sent in batches under these, oldest first. A push repeated after a timeout stores each message once.

`mirror: true` means **history only**: the messages were read from the phone's history for the first fill or for a Bring back. Each is filed with the `read` it carries, and on a conversation the owner closed it is filed closed, so it never reopens one. Everything that may be news is sent **without** `mirror`, a catch-up of a gap in the live stream included: those texts are filed as they arrive (unread, open) and a text from the other side reopens a closed conversation.

```json
{
  "account": { "id": "phone-1" },
  "mirror": false,
  "chats": [
    { "id": "c-101", "kind": "person", "name": "Dana Whitfield", "address": "+15555550123" },
    { "id": "c-202", "kind": "short-code", "name": "55501", "address": "55501" },
    { "id": "c-303", "kind": "named-sender", "name": "Example Bank", "address": "ExampleBank" }
  ],
  "messages": [
    { "chatId": "c-101", "id": "m-9001", "at": "2026-01-05T17:03:09Z", "out": false, "read": false, "text": "Running ten minutes late", "sender": { "address": "+15555550123", "name": "Dana Whitfield" } },
    { "chatId": "c-101", "id": "m-9002", "at": "2026-01-05T17:04:40Z", "out": true, "read": true, "text": "No problem" },
    { "chatId": "c-202", "id": "m-9003", "at": "2026-01-05T17:05:00Z", "out": false, "read": false, "text": "Your code is 000000" }
  ]
}
```

Answer (`PushResult`):

```json
{ "stored": 3, "repeated": 0, "leftOut": 0, "groups": 0, "skipped": 0, "leftOutChats": [] }
```

`mediaRead` (optional, a list of chat ids, at most 200) says these chats' last 30 days were read again for their FILES: every message the space stored before decision 39 has only a label, and a held message pushed again with a `file` is given the file's entry (nothing else of it changes). The marker is stored in the same write, and the chat is never asked for again (see `work`).

`leftOut` counts messages of chats on the left-out list (not stored; `leftOutChats` names them, so a bridge that missed the list learns it here). `groups` counts messages of a `group` chat that the inbox refused: always 0 from a space that carries groups (an older one refused every group message and counted it here, which is how a bridge learns the space is older). `skipped` counts messages whose chat the push did not describe.

### `events`

What the phone changed: edits, deletions and read marks. All three arrays may be empty (`edits` and `deletions` are required, `reads` may be absent). A deletion names its chat and the message ids; deleting a text is not carried, so a deletion is counted in `ignored` and changes nothing. A read mark says the owner read the chat on the phone: every incoming message of the chat sent at or before `upTo` is read in the inbox (it is never sent back to the phone and never marks anything unread). The bridge sends one when the phone says a chat is no longer unread (`upTo` is the time of the chat's latest message, as the phone has it) and, on every catch-up, for each listed chat the phone shows read.

```json
{
  "account": { "id": "phone-1" },
  "edits": [{ "chatId": "c-101", "id": "m-9001", "text": "Running fifteen minutes late", "at": "2026-01-05T17:06:00Z" }],
  "deletions": [{ "chatId": "c-101", "ids": ["m-9002"], "at": "2026-01-05T17:07:00Z" }],
  "reads": [{ "chatId": "c-101", "upTo": "2026-01-05T17:05:00Z", "at": "2026-01-05T17:08:00Z" }]
}
```

Answer: `{ "edited": 1, "ignored": 1, "read": 1, "unknown": 0 }`. A name of a message or chat the inbox does not hold (older than the fill, never carried, left out) is counted in `unknown`.

### `work`

What the bridge is owed. **It is the heartbeat**: the bridge asks when the space nudges it (see "The held socket"), once a minute otherwise, and every few seconds while its socket is down or the space has none, and the inbox records "checked in" from it (at most once a minute). The request carries the **capability flags** of this bridge: `sends`, `media`, `pictures`, `reads` (booleans, all absent from a bridge that takes none of them; sends are offered only to a bridge that says `sends: true`, files only to one that says `media: true`, a send that carries a picture only to one that also says `pictures: true`, and read marks to the phone only to one that says `reads: true`). A flag the space does not know is ignored, so a newer bridge on an older space (which offers none of the file work) and an older bridge on a newer space (which says neither flag) are both harmless. `newest: true` also answers the newest message held per chat, which is what the bridge's catch-up on every reconnect compares the phone's own listing against (the phone's conversations by last activity, each one newer than what the inbox holds read back).

```json
{ "account": { "id": "phone-1" }, "newest": true }
```

```json
{
  "leftOut": ["c-404"],
  "newest": {
    "c-101": { "id": "m-9002", "at": "2026-01-05T17:04:40.000Z" },
    "c-202": { "id": "m-9003", "at": "2026-01-05T17:05:00.000Z" }
  },
  "owed": [{ "kind": "fill", "chatId": "c-404", "days": 30 }]
}
```

- `leftOut` is the **whole** left-out list every time (at most 1,000 chat ids). Nothing of these chats is pushed, on any path, from the moment the bridge has the list, and the bridge reads the list before it fills anything.
- `owed` is what the inbox asks the bridge to do, oldest first, at most 50. Four kinds. A **fill** is offered again by every request until it is settled: the owner brought a chat back from the left-out list, so the bridge reads that chat's last `days` (30) days from the phone, pushes them with `mirror: true`, and reports the outcome. A **send** is offered **once** (below). A bridge ignores an item of a kind it does not know and never reports it.

  A **send** is a text the owner pressed Send on, or that Claude sent from a stored draft on the owner's recorded instruction: `{ "kind": "send", "messageId": "<the draft's id>", "key": "<uuid>", "text": "...", "chatId": "c-101" }` for a one-to-one chat or a group the phone has, or `{ ..., "to": "+15555550199" }` for a number the phone may never have texted (exactly one of `chatId` and `to`). `text` is plain, the draft's words trimmed, at most 4,000 characters. `key` is made once with the claim; the bridge gives it to the phone as the message's temporary id. It is offered only to a bridge whose work request says `sends: true`, at most five at a time, and **never twice**; the bridge begins none later than four minutes after it received the offer (it refuses it as `TOO_LATE`, nothing sent), so the space can tell how long a send may still land: whether Google stores a text sent twice under one key once is not proven, so a send that was offered and has no outcome is shown to the owner as "check your phone" and is never repeated. A send never offered within five minutes of its claim goes back to being a draft.
  A **read** is a read mark the owner's opening of a chat owes the phone (decision 40): `{ "kind": "read", "chatId": "c-101", "upTo": "m-9002" }`, where `upTo` is the phone's own id (as the wire spells it) for the newest incoming message that opening stamped read, never the newest message the chat has. It is offered, only to a bridge that says `reads: true`, by every request until an outcome settles it, and **dropped after two minutes** (`TEXTS_READ_OFFER_MS`) whether or not a bridge asked: the phone's read state is the whole conversation's, so a mark that went out late could clear texts the owner has not seen. It is owed ONLY by the owner's own opening of the conversation in the space; a push of any kind, the phone's own read marks, Claude and every other actor owe none. A mark that came from the phone is never sent back.
  A **media** is a file the space wants: `{ "kind": "media", "chatId": "c-101", "id": "m-9004", "mediaKind": "photo" }`. It is offered, only to a bridge that says `media: true`, by every request until the upload on the `media` call (or a `media` outcome) settles it, newest first, at most ten at a time. The bridge downloads exactly that message's file, if it is within the limit of its kind (10 MB for a `photo`, `voice` or `image`, 50 MB for a `video`), and uploads it. A send that carries a picture has one more field, `"picture": { "type": "image/png", "size": 48211 }` (type `image/png` or `image/jpeg`): the bytes are fetched on the `picture` call.
- `mediaRead` (only to a bridge that says `media: true`, and only while there are some) is the chats to read again, 30 days, for the files of messages stored before the space knew they had one: every chat with a conversation and no marker yet, the most recently active first, at most five at a time. The bridge reads each chat's last 30 days and pushes the messages that have a file with `mirror: true` and the chat id in the push's `mediaRead`.
- `newest` is keyed by chat id; `at` is ISO UTC. Message ids are not ordered, so the comparison is by time.

### `outcomes`

What became of the work it was owed.

```json
{
  "account": { "id": "phone-1" },
  "outcomes": [
    { "kind": "fill", "chatId": "c-404", "ok": true },
    { "kind": "fill", "chatId": "c-505", "ok": false, "reason": "CONVERSATION_NOT_FOUND" }
  ]
}
```

A send's outcome names the draft and the key it was offered under (an outcome for another key settles nothing):

```json
{ "kind": "send", "messageId": "m-d1", "key": "6f1c2f0e-7d4b-4c8e-9a52-0d3b1e5a7c90", "ok": true, "at": "2026-01-05T17:09:00Z" }
{ "kind": "send", "messageId": "m-d2", "key": "0b7a9d52-31c4-4f8e-8a6b-5e2d9c1f7a34", "ok": true, "at": "2026-01-05T17:10:00Z", "chat": { "id": "c-9100", "kind": "person", "name": "+15555550199", "address": "+15555550199" } }
{ "kind": "send", "messageId": "m-d3", "key": "c3d9e1a4-5b2f-4a77-b8c0-6d4e2f9a1b58", "ok": false, "reason": "NO_SIM" }
```

`ok: true` says the phone took it; for a send to a number, `chat` is the conversation the phone opened or found, described as a push describes a chat (the space files the text there, under the person of that number). The bridge does not know the phone's own id for the message then, so the space files it under a provisional key and the phone's copy, which arrives in a push with `key` on it, takes the phone's id and is not stored again. `ok: false` is sent **only when the bridge is certain nothing was sent** (the phone said no, or there was no conversation to send into); a send the phone may still make (no answer, the phone not answering) is **not reported**. The short codes the space has words for: `PHONE_REFUSED`, `NOT_DEFAULT_APP`, `NO_SIM`, `NUMBER_NOT_TEXTABLE`, `NUMBER_OPENED_A_GROUP`, `UNKNOWN_CHAT`, `BUSINESS_SENDER`, `LEFT_OUT`, `EMPTY`, `TOO_LONG`, `TOO_LATE` (the bridge began none within four minutes of receiving the offer, nothing was sent), `PHONE_NOT_ANSWERING`, `PHONE_UNREACHABLE`, and for a send with a picture `PICTURE_NOT_FETCHED` (the bridge could not get the picture from the space), `PICTURE_NOT_UPLOADED` (Google would not take it) and `BAD_PICTURE` (the bytes were not the picture offered); each says nothing was sent. Any other is said as the code.

A **read mark's** outcome names the chat and the message it was offered for (a newer mark that replaced it settles nothing, and is still offered): `{ "kind": "read", "chatId": "c-101", "upTo": "m-9002", "ok": true }`, or `{ ..., "ok": false, "reason": "NEWER_MESSAGE" }`. `ok: true` says the phone was told, or already had the chat read (nothing was sent). `ok: false` is sent only when the bridge is certain it marked nothing: `NEWER_MESSAGE` (the phone holds a message newer than `upTo` that the owner was not shown, so the chat was left as it was), `UNKNOWN_CHAT`, `LEFT_OUT`, `ID_NOT_KNOWN` (the phone's id cannot be got back from the wire's), `PHONE_REFUSED`, `TOO_LATE` (the bridge was first offered the mark more than a minute before it could begin, so none is made after the space has dropped it). The space deletes the owed mark either way and puts a refusal on record (`texts.read-mark-failed`); a mark the phone did not answer is not reported and runs out its two minutes.

A **file the bridge will never copy** is reported as `{ "kind": "media", "chatId": "c-101", "id": "m-9004", "ok": false, "reason": "too-large" }`, the reason one of `too-large` (over the limit once downloaded), `gone` (the phone no longer has the message or its file) and `failed` (the bridge tried and could not). The space stops asking and the line under the message says why. A file that was copied is not an outcome: its upload settles it. An outcome that names nothing owed is counted in `unknown`.

A `reason` is a short code of 1 to 120 plain characters (`A-Z a-z 0-9 _ space ( ) . : -`), never a message's text. Answer: `{ "settled": 2, "unknown": 0 }` (`unknown` is an outcome that names nothing owed). A failed fill is audited and kept: the space offers it again in `work` after ten minutes, up to five tries, and the owner's Settings shows the failure in words; the bridge keeps no memory of it across a restart and need not. After the fifth failure the space stops offering it until the owner presses Bring back again.

### `status`

What the bridge says of itself. It is sent when the state changes and may be repeated.

```json
{ "account": { "id": "phone-1" }, "state": "phone-not-answering", "since": "2026-01-05T16:40:00Z" }
```

`state` is one of `live`, `catching-up`, `phone-not-answering` (`since`, an ISO time, is required), `signed-out` (Google ended the bridge's sign-in; only the owner can sign in again; `reason` may carry a short code) and `session-taken` (another browser took the Messages for web session; the bridge is waiting to take it back). Answer: `{ "state": "phone-not-answering" }`. Whatever it last said, the bridge counts as **not checked in** after five minutes with no `work` request, and the space shows that in amber.

### `media`

(Decision 39.) A file the space asked for, as bytes: `POST /api/media?account=<id>&chat=<chat id>&id=<message id>`, the body the file itself (`Content-Type: application/octet-stream`) with a `Content-Length` (without one the door reads a small file in memory and refuses a larger one, 411; a body over 50 MB is refused before a byte is read, 413). It is accepted only for a message the space is waiting on (409 otherwise: never asked for, already kept, left on the phone, left out, deleted), only up to the limit of the file's kind (413, and the space then names the file too large), and never empty (422). The inbox keeps it in its raw-mail bucket and shows it to the owner alone, by what its first bytes say it is, never by the type declared. Answer: `{ "kept": true, "size": 48211 }`.

### `picture`

(Decision 39.) The one call that gives a file out: `POST /api/picture?account=<id>&message=<the offered messageId>&key=<the offered key>`, no body. The answer is the picture's bytes (`Content-Type` `image/png` or `image/jpeg`, `Content-Length`), and only while that very send is owed, carries a picture, was offered and may still land (409 otherwise; the bridge then sends nothing and says `PICTURE_NOT_FETCHED`). It changes nothing in the space.

## The held socket

`GET <door>/api/socket` with an `Upgrade: websocket` request and the door's two Access headers opens a socket the space keeps for this bridge. The space sends it text frames of one shape, `{"t":"nudge"}`: there is stored work, ask now. A bridge ignores any frame it does not know. The bridge may send `ping`; the object answers `pong` without waking. Everything else stays in the calls above: a nudge carries nothing, and the bridge's next `work` call is the same as ever. The upgrade is answered `426` (not an upgrade), `401` (no token named) or `503` (the space has no live object); a space older than this answers `404` or `405`, and the bridge then asks every few seconds as before. The space closes the socket an hour after it opened (close code 4402, "Present the token again."), whatever the token's assertion says (a service token's is minted per request and ends seconds later), and the bridge opens it again at once, presenting its token, asking at once. The bridge asks on a nudge, at once on a connection made, once a minute while connected, and after an answer that gave it new work to do, every few seconds; an answer that only offers again what the bridge already holds is followed by the minute's ask.

## What this contract does not carry yet

Nothing yet.
