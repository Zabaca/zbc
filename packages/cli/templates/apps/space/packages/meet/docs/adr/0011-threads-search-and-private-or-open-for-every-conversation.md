# Threads, search and the Private or Open switch, for every conversation

Status: accepted. Amends [CONTEXT](../../CONTEXT.md)'s "Not here" (threads and search). Builds on [0003](0003-workspace-one-object-two-doors-live-sockets-emailed-codes.md) and [0010](0010-connected-chats-are-a-kind-of-conversation-with-their-own-members-fed-by-one-bridge-through-one-door-each.md).

## What was decided

**A post may name the message it answers, one level deep.** A reply to a reply goes under the first message of its thread (`messages.reply_to` holds that first message, for every conversation, the team's and a connected chat's). The Phone conversation takes none. A reply may also be shown in the conversation (`also_in_room`). Unread counts replies as messages. The space's page draws replies under their first message with "N more replies" and Reply; the guests' page draws them too and lets a guest reply in a thread of a channel they are in, so a guest never sees a reply with no context. A first message deleted while it holds replies keeps its line ("Message deleted", `deleted_at`) and tells the feed so (an `edit` change with `deleted: true`); one with none is removed as before.

**Search names candidates in an index and a `LIKE` decides**, as the inbox's does (packages/inbox/src/store/search-index.ts): an FTS5 table with the trigram tokenizer, contentless and without positions, kept by triggers on `messages` (so a write path added later needs no call), asked as the AND of a word's trigrams. A search refuses under three letters, more than six words and a word over thirty letters (a `LIKE` pattern is at most 50 bytes on Cloudflare's SQLite), answers a page of twenty, newest first, only from the conversations the asker is in (an Open channel not joined, and the Phone conversation, are not searched), and says it is still indexing while messages from before the index are not yet in it. Those are filled a batch of 300 per five-minute sweep, newest first, from marks in `meta` (`search_from`, `search_floor`).

**A channel can be Private or Open, and its maker (while in it) or the owner switches it**, the rule archiving has. Open: a structure change every teammate receives, the channel shows in Browse, and joining it is reading it. Private: the channel leaves Browse and its people stay. Each switch is recorded (`chat_audit`: who, when, never a word). Nothing about existing channels changes when a store takes this version.

## Why

One chat system serves the team and every connected chat: threads, search and the switch are built once. The index is cheaper to keep correct as triggers than as calls, and cheap enough to fill by batch beside a live store.
