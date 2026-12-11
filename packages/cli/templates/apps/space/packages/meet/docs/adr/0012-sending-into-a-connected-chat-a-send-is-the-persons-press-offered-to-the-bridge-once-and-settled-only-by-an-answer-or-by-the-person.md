# Sending into a connected chat: a send is the person's press, offered to the bridge once, and settled only by an answer or by the person

Status: accepted. Builds on [0010](0010-connected-chats-are-a-kind-of-conversation-with-their-own-members-fed-by-one-bridge-through-one-door-each.md) and [0011](0011-threads-search-and-private-or-open-for-every-conversation.md).

## What was decided

**Only the person a chat listens as writes in it, and only by pressing Send.** A teammate who joined an Open connected channel reads it and is told "Only <person> can send here". Nobody else, no guest and no assistant, sends into a connected chat as that person without their press (or, for the assistant, an instruction through the inbox's send rule, which this slice does not build: the assistant's side is below). The space refuses a send unless the chat is set up and not changed to another person, the account is still in the room, the chat is not paused, and its bridge said within five minutes that it makes sends (`work` with `sends: true`; `chat_state.sends_at`). A page whose bridge does not make sends is drawn as before: read here, open it there.

**A press makes the line at once and owes the bridge one send.** The message is stored in place (`messages.send_state = 'sending'`, with the send's `send_key` and `pressed_by`) and a row in `chat_sends` is owed to the bridge. The line is the person's alone to see until the service has it: history, a thread and search leave pending lines of others out, and the counts, the newest line and the feed's `message` change go to the one person. A press is once per compose key (the same as a post), at most 4,000 characters, words only, one level of thread (a thread's first message must be a message the service has given its id for). "Also send to the channel" does not exist for a connected chat.

**A send is offered once.** `work` offers at most five sends never offered, and writes `offered_at` in the same step that offers them. Nothing puts a send back: not a timeout, not the person's "it did not", not a retry. A send not offered within five minutes of the press is failed by the space ("did not send": nothing was sent, since nothing was offered). This is the rule a bridge's own restart showed: a bridge that restarts between posting a send and reporting its outcome would post it twice if the same send were offered again.

**The bridge answers through `outcomes`, and only about what it was offered.** An answer names a send of its own chat by `id` and `key`. `ok: true` (a service message id and time) makes the line the service's own. `ok: false` says it is certain nothing was made; the line then says "did not send" with fixed words the space chooses from the reason code, never the bridge's own words. No answer is not a refusal: **a send offered and not answered for ten minutes is "check <service>"**, which only the person settles (one exception: a late, certain `ok: false` from the bridge for a send the person has not yet settled ends it as "did not send") ("it went" or "it did not"; neither offers anything to the bridge). A later answer from the bridge does not undo what is known (a copy that came back, or the person's "it went"), except that a late `ok: true` for a send the person called failed is the truth and is taken.

**The bridge's own copy of the message is the same line.** The send carries its key through `work`; the bridge puts it on its copy as `key` when it pushes it, and the space matches the copy to the send: the person's line takes the service's id, time and words, and there is one line. A copy that arrives with no key (the bridge restarted and lost it) is a service message of the person's own, a second line beside a line that is "check <service>"; settling "it went" merges them (the pending line goes, the copy stays).

**"Did not send" offers Send again, which is a NEW send.** (This departs from the option's "goes back to a draft": a failed send stays in place as a line, with Send again and Discard, so what the person pressed is never moved.) It has its own key and replaces the failed line (its words and thread are the failed line's); a second press of Send again for a line already replaced is refused. Discard removes a failed line, unsent.

**A draft is words waiting for the person's press.** `chat_drafts` holds a draft for a connected conversation (or one of its threads), made by the person or, in the next slice, by Claude. It is shown above the composer, marked as a draft and not sent, and goes only when the person presses Send (the same send as a typed one, once per key). A change or a send names the revision the person read, so words the person did not see are never sent; a draft Claude changed since is refused with its new words read again.

**Who pressed, never the words.** `chat_audit` records `send` (with `again` for a retry), `settle` (`went` or `did-not`), and the draft's `change`, `discard` and `send` (whose words it was: `own` or `claude`), for the person who did it.

## For the assistant's side (not built here)

Claude reading connected rooms, writing a draft through its own door, and an instructed send through the inbox's gate (the inbox's send rule) need the Meet face for the inbox and the router's gate; this slice builds the person's Send and the drafts the person makes, and leaves the draft's author field (`madeBy`, `changedBy`) and the record of who instructed, ready for it.

## Where it breaks

- A bridge restart mid-send: the send has no outcome and, after ten minutes, reads "check <service>"; the copy that comes back has no key and the person settles it. Nothing is posted twice, because the space never offers it again and the bridge refuses a key it began.
- A bridge that answers `ok: true` for a send the space already failed: the line becomes the message (the truth wins).
- A paused chat or a bridge that stops saying it makes sends: the composer reads "open it there" within five minutes and a press is refused with the reason in words.
- The schema additions (`chat_state.sends_at`, an index on `chat_sends.message_id`) are appended; no list is edited in place.
