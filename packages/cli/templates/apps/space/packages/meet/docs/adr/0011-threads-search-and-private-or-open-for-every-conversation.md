# Threads, search and the Private or Open switch, for every conversation

Status: accepted. Amends [CONTEXT](../../CONTEXT.md)'s "Not here" (threads and search). Builds on [0003](0003-workspace-one-object-two-doors-live-sockets-emailed-codes.md) and [0010](0010-connected-chats-are-a-kind-of-conversation-with-their-own-members-fed-by-one-bridge-through-one-door-each.md).

## What was decided

**A post may name the message it answers, one level deep.** A reply to a reply goes under the first message of its thread (`messages.reply_to` holds that first message, for every conversation, the team's and a connected chat's). The Phone conversation takes none. A reply may also be shown in the conversation (`also_in_room`). Unread counts replies as messages. The space's page draws replies under their first message with "N more replies" and Reply; the guests' page draws them too and lets a guest reply in a thread of a channel they are in, so a guest never sees a reply with no context. A first message deleted while it holds replies keeps its line ("Message deleted", `deleted_at`) and tells the feed so (an `edit` change with `deleted: true`); one with none is removed as before.

**Search names candidates in an index and a `LIKE` decides**, as the inbox's does (packages/inbox/src/store/search-index.ts): an FTS5 table with the trigram tokenizer, contentless and without positions, kept by triggers on `messages` (so a write path added later needs no call), asked as the AND of a word's trigrams. A search refuses under three letters, more than six words and a word over thirty letters (a `LIKE` pattern is at most 50 bytes on Cloudflare's SQLite), answers a page of twenty, newest first, only from the conversations the asker is in (an Open channel not joined, and the Phone conversation, are not searched), and says it is still indexing while messages from before the index are not yet in it. Those are filled a batch of 300 per five-minute sweep, newest first, from marks in `meta` (`search_from`, `search_floor`).

**A channel can be Private or Open, and its maker (while in it) or the owner switches it**, the rule archiving has. Open: a structure change every teammate receives, the channel shows in Browse, and joining it is reading it. Private: the channel leaves Browse and its people stay. Each switch is recorded (`chat_audit`: who, when, never a word). Nothing about existing channels changes when a store takes this version.

## Why

One chat system serves the team and every connected chat: threads, search and the switch are built once. The index is cheaper to keep correct as triggers than as calls, and cheap enough to fill by batch beside a live store.

## Built in this slice, beyond what the option named

**The change window is counted over what a person may be sent.** `catchUp` cuts the changes it reads to those a person could be sent (their own, their conversations', an Open channel's structure for a teammate) in the statement that reads them, before counting against the 1,000 window, and then keeps `visibleTo` as before. It was built here, not in the option, because a busy connected chat would otherwise fill the window of every teammate who is in none of its rooms and make their pages reload for traffic they can never see. The cut is exactly as strict as `visibleTo`: it only decides what is counted, never what is shown.

**A room that stops being a channel is not shared on.** When the bridge describes a room that was a channel as a direct message or a group chat, it is made Private and everyone but the person the chat listens as is taken out, whoever added them (and each is told), because what was opened to the team as a channel must not follow the room into a conversation that was never open. The switch is recorded as the bridge's.

**A change of the listening person hands nothing over.** Direct messages and group chats belong to the held service account's person. If the company list names another person for a chat, the rooms stay as they were, the door refuses everything but `status` (409, in words), and the Settings card of the new person says so, until the chat is started afresh (its held account and rooms cleared by hand: there is no reset button yet) or the list is put back.

**A chat that is no longer declared, or whose switch is off, shows nothing.** Its rooms are archived on the next start or sweep (so no list, Browse, join or search finds them) and are back as they were when it is declared and on again. Nothing is deleted.

**Leaving.** A teammate who joined an Open connected channel may leave it; a person the company list puts on it (added by nobody) stays on it.

**Search in a chat's own list** is cut to that chat (`chat=<id>`), by the room's source.

**The schema lists.** `WS_ADDED_TABLES`, `WS_ADDITIONS` and `WS_ADDED_INDEXES` were edited in place while connected chats were unreleased (nothing we run holds 0.4.24); each says so in its comment. From this release on they are append only.

## For the sending slice (not built)

The Home bridge found that a restart between posting a send and reporting its outcome would post it twice if the space offered the same send again. So the space must never re-offer a send that got no outcome without the person settling it ("check <service>"), and a send carries its key so the bridge's own copy of the message, when it comes back in, is matched to it and not shown twice.
