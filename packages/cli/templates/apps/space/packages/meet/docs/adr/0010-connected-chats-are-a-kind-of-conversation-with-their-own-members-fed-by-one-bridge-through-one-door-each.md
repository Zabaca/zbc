# Connected chats are a kind of conversation, with their own members, fed by one bridge through one door each

Status: accepted. First slice: the store, the door, the wire, the Settings card. Second: what people see in Meet's pages, read only (below, "Shown in Meet"). Sending from Meet is the slice after (built in [0012](0012-sending-into-a-connected-chat-a-send-is-the-persons-press-offered-to-the-bridge-once-and-settled-only-by-an-answer-or-by-the-person.md); the page below is read only for everyone but the person the chat listens as). Builds on [0003](0003-workspace-one-object-two-doors-live-sockets-emailed-codes.md) (the Workspace object and its core) and [0004](0004-phone-telnyx-behind-one-client-calls-held-until-meet-approves-rules-in-the-workspace-object.md) (a kind of conversation with its own rules and a sender that is not a person: the Phone).

## What was decided

**A connected chat is an account at an outside chat service whose rooms and direct messages a bridge copies into Meet.** The company declares it (`connectedChats` in the declaration, with its switch): an id, a name, the person it listens as, optionally the people it also puts on its channels, and a door. Nothing in Meet names a service. The wire the bridge speaks is `../chat-wire.md`, owned by Meet and parsed by `src/chat-wire.ts`.

**Each room of a chat is a conversation of a kind of its own (`conversations.kind = 'connected'`)**, made by the first push that describes it, keyed by the chat and the bridge's own id for the room (`source`, `room_id`; unique). Rules Meet has for a channel do not reach it unless written for it: every list and every check of the previous paths asks for `channel`, `dm` or the person's own membership.

**Who is on a connected room is `chat_members`, not `conv_members`.** This is the one decision that keeps the previous version of the space safe over a store that holds a connected room: a version that does not know the kind finds no member in it, so it lists, reads and posts in the team's conversations exactly as before and shows nothing of a connected room, and no code path of it can read or post to one. A test asks the previous version's own statements of such a store (`test/chats.test.ts`, "the previous version over a store that holds a connected chat"). The same rule is why this slice shows nothing on Meet's pages: reading and sending in a connected room is written for the slice that makes the new code ask `chat_members`.

**A room arrives Private, with the person the chat listens as on it.** The people the declaration names for the chat are also on each CHANNEL, and never on a direct message or a group chat. A guest of Meet is never on one (the person of an address must be a teammate of the install). The service's own word for a room (`private`) is shown and never decides who sees it in Meet. Meet's Private and Open of a connected room, and who can change it, are not touched by a push.

**A message from someone outside the space's people is a row whose `person_id` is `chat:<chat id>`**, as the Phone's is `phone`, with the author's name, kind (`person`, `bot`, `service`) and organisation in columns beside it: no person row is made for an outsider. The account's own messages are the listening person's. A name is a label, mended and cut and never refused.

**A copy of the past is history.** A push says `history: true` for it: the messages are stored read for the people on the room (never past a live message they have not read) and the push writes one change per room, none per message, so a first copy of a year of messages is not a year of changes. A live message is a change like any other; an edit keeps one change per message and a deletion removes the words and keeps the line, so a thread still has its first message. The feed keeps the changes with no audience in this version; a catch-up reads them as nobody's.

**One account per chat, held for the life of its rows.** The first call names the account the bridge listens as; a call that names another is a 409 and stores nothing, so a bridge pointed at the wrong account writes nothing.

**Pause stops everything in and out.** The person the chat listens as presses it on the chat's card in Settings (nobody else can). While paused a push and events are a 423 with nothing stored and `work` says `paused: true`; resuming asks the bridge, on its held socket, to ask now, and it catches up from what the space holds (`work` with `newest`). Pausing twice is pausing once; each press is recorded in `chat_audit` (who and when, never a word of a message).

**One door per chat, answered by the Worker over Meet's part.** `packages/space/src/chat-door.ts` (company layer ADR 0002, amended) checks, before the person check, that the request's assertion verifies for THAT chat's Access application, is a service token, and that the token's id is the one this Worker was deployed with for that chat; then it hands the call to `MeetPart.chatDoor`, which can do the five calls and nothing else of Meet. A chat's variables are named from its id (`CF_ACCESS_AUD_CHAT_<ID>`, `CHAT_ACCESS_CLIENT_ID_<ID>`) and its zbc instance is `space-chat-<id>-access`: the one place an install's content derives an instance name, because the chat's id is stable for its life and an install without a chat has none. Another door's token and another chat's are for other applications and so other audiences.

**The Workspace object serves the chats' core on its own method** (`invokeChats`, as `invokePhone`): the router has no route to it, and the Workspace's `WS_METHODS` does not list the desk the chats core is built from, so nothing but the object's own wiring can post as a chat.

## What it costs

- The store gains five tables (`chat_state`, `chat_members`, `chat_drafts`, `chat_sends`, `chat_audit`; the last three hold what sending will use and nothing writes the drafts and sends yet) and columns on `conversations` and `messages`, added forward-only and run on every boot, with two indexes made after the columns exist. A test opens a store made before this version, keeps every row as it was and starts twice.
- A connected room's changes are stored in the shared feed with no audience, so a busy chat counts toward the 1,000-change window a page's catch-up reads; the slice that shows rooms must keep a page from reloading for changes it can never see.
- The card in Settings shows a number of rooms and messages and a state, never a message's words.

## What comes next

Rooms that people see and read (the new code asking `chat_members` in the places the previous code asks `conv_members`), who may add people and switch a room Open, sending (drafts, the repeat key, `work`'s owed sends and the outcomes), and files.

## Shown in Meet, read only

**Every read of who is in a conversation asks both tables** (`ALL_MEMBERS` in `workspace.ts`: `conv_members` and `chat_members`), and so does every read of how far a person has read; a conversation is in one only. The previous version of the space, which reads `conv_members` alone, still finds no member in a connected room: that safety is why the tables are two, and the new version pays for it with a union in each read.

**A room is listed apart, and mixed by the page.** Meet's overview has a `connected` list beside `direct` and `channels`, each room with its chat's id and name (the tag), its kind at the service, its Private or Open, where it lives (a link), whether the account has left it, its newest line and its unread count. The space's page draws the rooms in its Channels list (a channel), its Chat list (a direct message or a group chat) and All, with the tag and, for a channel, the Private mark; and gives each chat a menu item of its own under Channels with the person's unread count there. A room opens at the same key as any conversation of Meet's (`chat:channel:<n>`), with the row saying where it comes from.

**Nothing is written from the space in this slice.** A post, an edit, a delete, a rename, an archive or a leave of a connected room is refused in words; a message of one has `readOnly` and no buttons; a message from the service's own bot or from another organisation says so (`from`). A line the service deleted says "Message deleted", and a file is its name.

**The switch between Private and Open belongs to the person the chat listens as, and only for a channel.** A direct message or a group chat is never open, whoever asks. Opening is a structure change every teammate receives and puts the channel in Browse, where a teammate joins it (reading it from then on, its history before not unread); making it Private again leaves Browse and keeps those who joined. Each switch is recorded in `chat_audit` with who and when, never a word of a message.

**A page is not asked to reload for what it cannot see.** The change window (1,000 changes) is counted over the changes a person may be sent, cut in the statement that reads it, so a busy connected chat fills the windows of the people in it and nobody else's.
