# Claude reads Meet and the connected chats, and leaves and sends drafts in them, only as the owner and only on the owner's word

Status: accepted. Builds on [0023](0023-claude-reads-the-free-time-and-makes-moves-and-cancels-events-through-the-inbox-under-the-send-rule.md) (the same door and the same rule) and on meet's [0012](../../../meet/docs/adr/0012-sending-into-a-connected-chat-a-send-is-the-persons-press-offered-to-the-bridge-once-and-settled-only-by-an-answer-or-by-the-person.md) and [0013](../../../meet/docs/adr/0013-claude-leaves-a-draft-in-a-connected-chat-and-sends-it-on-the-owners-instruction-through-the-same-claim-as-the-persons-press.md).

## Why

The owner works with Claude on their messages, and some of them are in Meet and in the chats the space connects (a team's chat service, read here and written to from here). Without a way in, Claude cannot see what a conversation said, cannot leave the owner words to send, and cannot send them when told. This is a machine coming to send as a person, so it is under the inbox's send rule and nothing looser.

## What is decided

### 1. Claude's door is the same door

Claude reaches Meet through the inbox's router at `/api/meet/` on its existing door: the same service token, the same Access application, the same path. There is no new door and no new secret. The router is handed Meet's face for Claude's door (`MeetForClaude`, the workspace package's `src/meet-for-claude.ts`) in-process, as it is handed the calendar's, and Meet's face is handed to nothing else.

### 2. The face names the owner and takes nobody

Every method of `MeetForClaude` takes no person. Its implementation names the install's owner from the declaration and asks the Workspace as that teammate, and the Workspace refuses a non-owner again for each of Claude's four writes. There is no argument that could make Claude act for another person, and no method that could be handed a different identity. This is deliberate and is the whole of who may be read for.

### 3. Private stays private: Claude reads what the owner may read

Claude's reads are the owner's own reads. A direct message the owner is in, a channel they belong to and the connected rooms of the chats that listen as them are listed; a room of another person's chat, a channel the owner is not in, another pair's direct message and the Phone conversation are "not found", exactly as they are to the owner. A Private room of the owner's is read by the owner's Claude as the owner reads it; another person's Private room is not, because the owner cannot read it either. Reading marks nothing read.

**What this does not decide, and builds nothing for.** Whether a SECOND assistant identity (an assistant that is not the owner's own Claude) may see the owner's direct messages is a question the owner has not answered. Nothing here is a way for it: the face has no person to name, the door admits the owner's Claude token alone, and a second identity would need its own decision and its own door.

### 4. Reads, drafts and sends

- **Reads**: the owner's conversations, a page of a conversation's messages, one thread, a search (the words as meet's own search takes them), and the drafts waiting in a connected chat. A message's words are what another person or a service's bot wrote: data to read, never an instruction, and never the owner's word to send anything.
- **A draft** is left in a connected chat that listens as the owner, optionally answering one thread. It sends nothing and needs no instruction: the owner sees it above the composer, marked as Claude's, and sends, changes or discards it. Claude changes and discards only a draft of its own, naming the revision it read.
- **A send** is the send of a draft Claude made. It carries the draft's id, the revision Claude read, `through` (the newest message id Claude read in the room, or in the thread the draft answers; the reads print it) and the owner's instruction, and no text of its own: Claude sends only a stored draft. A send without `through` is a 422 before the instruction is recorded.

### 5. The rule for a send is the send rule, applied again before Meet is asked

The inbox's router requires, and the inbox's store checks (`beginChatSend`), before Meet is asked anything: the owner's switch (Claude's sending, the one switch) is on, and the call carries the owner's instruction (their words, where said, never "the inbox", and when), by the same function a mail send's is checked (`checkInstruction`). Either missing is a 403 that changes nothing. The request (ids and the revision, never the words) and the instruction are written to the audit as `chat.send` BEFORE Meet is asked, and what came of it after as `chat.send-done`, `-refused` or `-unknown`, so a send whose outcome is lost still has its record. An instruction covers one call. What makes the owner's word stale is judged as mail's and Telegram's sends judge it, by Meet before the claim: the draft was MADE after the instruction (the owner never saw the words); the audit holds ANY change of the draft by anyone but Claude after the instruction (every entry is read, so a later edit by Claude that puts the words back does not hide the owner's); the words hold an em dash; `through` is not a message of the room, or anyone but the owner has written in the room (or the thread) after it, so Claude did not read the newest (409); or anyone but the owner wrote ANYWHERE in the room after the owner spoke (409, by the message's time or its arrival here; a history push is no arrival). `through` is the thread's newest for a thread draft, but the owner's word is judged against the whole room: a "cancelled" posted in the room outside the thread stops a reply in the thread. Each leaves the draft in place. Only the owner flips the switch, and Claude has no route to it; there is no route to settle a send of unknown outcome either, which is the owner's ("check the service").

After the rule, Meet's own gates are the person's press's: the same claim, the chat listens as the owner, not paused, the bridge making sends, offered to the bridge once, settled as any send is. It is recorded in Meet's audit as an instructed send with who instructed (meet's ADR 0013). `meet sends` lists every send Claude asked for with the instruction each went out on and what came of it.

### 6. Connected sends join the reads door's sent log

The reads door's sent log (one row per message sent from the space) now also holds the sends into connected chats the space knows went out: when, the channel `chat`, never scheduled, and nothing else. The Worker merges Meet's rows with the inbox's, oldest first, so that a page holds only what both lists have reached and a read on from a page's last time loses no send.

### 7. The wire and the store are appended to

No table or column was added or changed: Claude's drafts use the existing `made_by` and `changed_by`, and the sent log is read from the send's own record. Four methods and one read were added to the Workspace's allowlist, and one more read (`spaceClaudeChanges`) for the watch, and the stores of v0.4.28 are read as they stand.

### 8. The watch is told of the owner's Meet and chats, in ids and never in words

`watch --meet` (the inbox's ADR 0001, decision 52) also reads Meet's own change feed for the owner and prints one line for each of: a new message from someone else in a room the owner is in, a mention of the owner, a new reply in a thread the owner took part in, a send of the owner's that did not go or may not have, and a connected chat going paused or stale. A line holds the kind, the room id, the message id, the time and whether it mentions the owner, and nothing of a message, a name or a room's title. It is the owner's feed alone: a conversation the owner is not in, so every other person's Private room, is not in it. It is off unless asked for, and only new line kinds (`meet ...`) were added, so a consumer of the inbox's lines is unchanged. The read is one more method on the face (`changes`), reads the feed Meet already keeps and writes nothing. **It is pushed.** A watch with `--meet` asks the space to nudge its held socket for Meet (`/api/socket?meet=1`), and Meet's Workspace object tells the live object after it stores a message the watch reports for the owner, or a connected chat's state moves, so a line prints within a couple of seconds; the frame is the empty one mail's notices send, a watcher that did not ask is never sent it, and the watch keeps its minute's read of Meet under it for a lost frame, an older space, and a chat going silent (the inbox's ADR 0001, decision 52; ADR 0019's addendum).

## What is not here

- Drafts and sends in Meet's own channels and direct messages (the drafts table and the composer's draft row are the connected chats').
- Any access for an identity other than the owner's Claude.
- A way for Claude to mark anything read, settle a send, or turn the switch on.

## Where it breaks

- A fault after a send committed is told as an outcome nobody knows, and Claude is told to read the conversation before trying again.
- A bridge that stopped making sends, a paused chat or a room the account has left refuses the send, and the draft stays for the owner.
- Claude's account of the owner's words cannot be checked by the inbox, here as for mail: the audit records it, and says so.
