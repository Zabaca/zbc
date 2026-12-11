# Claude leaves a draft in a connected chat and sends it on the owner's instruction, through the same claim as the person's press

Status: accepted. Builds on [0012](0012-sending-into-a-connected-chat-a-send-is-the-persons-press-offered-to-the-bridge-once-and-settled-only-by-an-answer-or-by-the-person.md). The rule that decides whether Claude may send at all is the inbox's and the space's ([the space's ADR 0027](../../../space/docs/adr/0027-claude-reads-meet-and-the-connected-chats-and-leaves-and-sends-drafts-in-them-only-as-the-owner-and-only-on-the-owners-word.md)); this records what the Workspace itself does and refuses.

## What was decided

**Claude acts as the owner and nobody else.** Four methods of the Workspace (`spaceClaudeDraftMake`, `spaceClaudeDraftChange`, `spaceClaudeDraftDiscard`, `spaceClaudeDraftSend`) are called as the teammate actor the space names, and each refuses unless that teammate is an owner of the install (403). The space's face for Claude's door (`claudeMeet`, in `space-meet.ts`) names the install's owner itself and takes no person at all, so there is no argument that could name another. A draft is made only in a connected conversation that listens as that owner (`draftOwner`: the same rule that decides who sees, changes, sends and discards a draft); in a chat that listens as someone else it is refused as if there were no such chat.

**A draft of Claude's is marked, and only Claude changes it.** `chat_drafts.made_by` and `changed_by` are `claude` where Claude wrote them (never a person's id), which is what the person's page already reads as "Claude's draft". Claude changes or discards only a draft it made (403 for any other), naming the revision it read (a draft the person changed since is a conflict, so Claude never writes over words it did not read). At most ten drafts wait in one conversation. A thread draft names the first message of the thread and is checked the way a send's is.

**A send of Claude's is the person's own claim.** `spaceClaudeDraftSend` calls `claimSend` for the owner with the draft's words, so every gate is the person's press's: the chat listens as the owner, the account has not left, the people key is unchanged, the chat is not paused, the bridge said within five minutes that it makes sends, the pace limit, the thread. The line is the owner's own until the service has it; the bridge is offered it once; the person settles a "check" and only the person. The draft goes in the same step, so one instruction sends once. There is no compose key: nothing is left to press twice, and a repeat finds no draft.

**The instruction is the inbox's to require; the Workspace refuses a draft changed after it.** The router in the inbox checks that the owner's switch is on and that the call carries the owner's instruction, and records both before this is asked (the space's ADR 0027). The Workspace receives the time the owner said it, and refuses (409) a send of a draft whose last change was by anyone but Claude after that time: the owner has not agreed to those words. It also refuses a revision other than the one Claude read.

**Who instructed is in the audit, never the words.** `chat_audit` records Claude's `draft.make`, `draft.change`, `draft.discard`, and the send as `send` and `draft.send` with actor `claude` and the detail `instructed by <the owner's person id>`; the owner's words and where they were said are in the inbox's audit (`chat.send`), where the instruction check lives.

**Connected sends join the reads door's sent log.** `chatSentLog` reads `chat_sends` for the sends the space knows went out (`sent`, or `went` by the person's word) and answers ids and times, with the channel `chat`: no words, no person, no conversation, no schedule. Its ids are the send's number plus `MEET_SENT_LOG_ID_BASE` (2 to the 40th), so they never meet an id of the inbox's audit; the Worker merges the two lists (the space's ADR 0027).

## What is not here

Drafts and sends in Meet's own channels and direct messages. The drafts table and the composer's draft row are the connected chats'; Claude reads Meet's own conversations, but writes nothing into them in this version.

## Where it breaks

- A fault on the hop to the Workspace after a send committed is thrown, never answered, and the inbox then records the send as "outcome unknown" and tells Claude to read the conversation before trying again.
- A draft the person changed in a second window while Claude read it is a conflict at the revision, and a change after the instruction voids the instruction.
- A chat paused or whose bridge stopped saying it makes sends refuses the send and leaves the draft where it was.

## What makes the instruction stale (added in the review of 0.4.29)

`spaceClaudeDraftSend` takes the `through` Claude read to and refuses, before the claim: a draft made after the instruction; any non-Claude `draft.*` entry for that draft in `chat_audit` after the instruction (the entries now carry `draft <id>` in `detail`, so the audit says which draft, and a later edit by Claude cannot hide an earlier one); words with an em dash; a `through` that is no message of the room; a message from anyone but the owner after `through` in the room (or the thread the draft answers); and one that arrived after the instruction (anywhere in the room, also outside the thread a draft answers; `through` alone is the thread's). The draft stays in every case. `chat_audit` gained no column.

