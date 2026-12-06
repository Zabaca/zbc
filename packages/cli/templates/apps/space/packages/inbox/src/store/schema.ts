/**
 * The inbox's schema, and the thing that applies it.
 *
 * ── WHY THIS FILE EXISTS AT ALL ──────────────────────────────────────────
 * A Durable Object's SQLite has no `migrations_dir`. Nothing runs a `.sql` file
 * against it and `wrangler d1 migrations apply` cannot see it, so the equivalent
 * is code, and it runs itself: the object's constructor applies whatever is
 * missing inside `blockConcurrencyWhile`, before a single request is served.
 * There is no forgetting a migration; the storage and the schema are one deploy.
 * It is a small runner of the shape any Durable Object store needs.
 *
 * ── WHY IT TAKES A PORT ──────────────────────────────────────────────────
 * `migrate` takes an `InboxSql`, not a `DurableObjectState`, and this module
 * imports nothing from `cloudflare:workers`, so the real migrations run under
 * `bun test` against a real SQLite (test-support/sql-over-sqlite.ts).
 *
 * ── THE RULE FOR ADDING ONE ──────────────────────────────────────────────
 * APPEND. Never edit a statement that has shipped, and never reorder: the applied
 * version is the array's length, so an insertion in the middle silently
 * re-numbers everything after it and a deployed object skips a migration it has
 * not run. test/schema.test.ts pins the version.
 *
 * ── WHAT EACH MIGRATION HOLDS, AND WHY A LATER ONE CAN ADD MORE ──────────
 * Migration 0 had no Gmail. Migration 2 (connecting Gmail, the fill, push, the daily job)
 * added `mailbox`, `conversation.mailbox_id` and the thread id,
 * and the Gmail columns on `message`. Migration 3 (read and closed kept in step with
 * Gmail) added the read and closed stamps on `message`. Migration 4
 * (sending by the owner) added a draft's revision and a message's
 * Reply-To. Migration 5 (Clients) added the Client assignment on
 * `contact`. Migration 6 (Claude sends on the owner's instruction) added the
 * `setting` table for Claude's sending switch and the instruction recorded on a send.
 * Notifications added
 * migration 7: the `device` table and a message's notification marks. A business mailbox fed by Cloudflare
 * added migration 8: the mailbox
 * table made again to allow a second kind, and what a message from Cloudflare needs. The assistant
 * added migration 9: whether it runs, who set a sort, the work it owes, what each call
 * cost, and the knowledge base's shape. The draft chat and the knowledge base's page added migration 10: the
 * chat's turns and a proposed change's target. The spam check added migration 11: what the spam classifier said
 * of a message. Several Gmail accounts added migration 14: when a grant lapsed, and the label of the account that already exists. The Telegram bridge
 * added migration 16: the mailbox table made again for a third kind, and what a Telegram chat, person and message need. Its groups and channels added migration 17: a chat's kind, a supergroup's or channel's own position, the identity that stands for a group, and whether a group message is addressed to the owner. A mailbox on the install's own mail server added migration 18: the mailbox table made again for a fourth kind (read and written over JMAP) and the server's own message and thread ids. Mailbox people added migration 19: the people of every mailbox. The calendar summary added migration 20: what an email's calendar part says, on the message. The company's leads added migration 21. The texts bridge added migration 22: the mailbox table made again for a fifth kind, and what a text conversation needs. The kept summary of every conversation added migration 24: its tables, the triggers that mark a changed conversation, the menu's totals and the counts of what each mailbox holds.
 * There is NO approval column anywhere: Claude's send is
 * authorised by the owner's instruction, recorded with each send, in place of an approval step.
 * `message.status` already names every status that is used, because SQLite
 * cannot alter a CHECK and a rebuild of the largest table is not a migration to
 * write twice.
 */

export type InboxMigration = string

/**
 * Applied in order, once each, ever. `inbox_meta` holds the count applied. Each
 * entry may hold several statements; a Durable Object's SQLite runs them in one
 * implicit transaction per `exec`, so a half-applied migration is not reachable.
 */
export const INBOX_MIGRATIONS: readonly InboxMigration[] = [
  // 0 ── people, their addresses, conversations, messages, and the audit log.
  //
  // ── A CONTACT IS A PERSON AND AN IDENTITY IS ONE WAY TO REACH THEM ─────
  // Two addresses and a phone number are one contact with three identities.
  // `identity` is unique per (kind, address) and belongs to exactly one contact,
  // so merging two contacts later moves identities and nothing else, which is
  // what makes a merge undoable. A contact has NO Client column yet: grouping by
  // Client arrives with migration 5, and it reads the Clients part's list rather than keeping one.
  //
  // ── A CONVERSATION KNOWS ITS PEOPLE ONLY THROUGH `participant` ─────────
  // Not through a `contact_id` on the conversation. After a merge the
  // conversations follow the identities with no rewrite, and a thread with three
  // people is the same shape as a text with one.
  //
  // ── `message.identity_id` IS WHO IT IS TO (OR FROM) ────────────────────
  // `conversation_id` is NULL for a draft that has not been filed: a new email
  // to a contact has no thread until it is sent. Marking a draft sent files it on
  // the contact's manual conversation for that channel.
  //
  // `source_ref` is unique and is how the Outbox carry is idempotent: a second
  // run finds `outbox:<id>` and does nothing to it.
  //
  // ⚠️ `created_by`, `updated_by` and `sent_by` come ONLY from the verified
  // Access identity, never from a request body. A person is their address and
  // an agent is `agent:` and its token's client id, so the column answers which
  // kind made a change without a second column to be wrong about.
  `
  CREATE TABLE "contact" (
    "id" TEXT PRIMARY KEY,
    "name" TEXT NOT NULL,
    "created_at" TEXT NOT NULL,
    "created_by" TEXT NOT NULL
  );

  CREATE TABLE "identity" (
    "id" TEXT PRIMARY KEY,
    "contact_id" TEXT NOT NULL REFERENCES "contact" ("id"),
    "kind" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "created_at" TEXT NOT NULL,
    UNIQUE ("kind", "address")
  );
  CREATE INDEX "identity_contact_idx" ON "identity" ("contact_id");

  CREATE TABLE "conversation" (
    "id" TEXT PRIMARY KEY,
    "created_at" TEXT NOT NULL,
    "last_activity_at" TEXT NOT NULL
  );
  CREATE INDEX "conversation_activity_idx" ON "conversation" ("last_activity_at");

  CREATE TABLE "participant" (
    "conversation_id" TEXT NOT NULL REFERENCES "conversation" ("id"),
    "identity_id" TEXT NOT NULL REFERENCES "identity" ("id"),
    "role" TEXT NOT NULL CHECK ("role" IN ('from', 'to', 'cc')),
    PRIMARY KEY ("conversation_id", "identity_id")
  );
  CREATE INDEX "participant_identity_idx" ON "participant" ("identity_id");

  CREATE TABLE "message" (
    "id" TEXT PRIMARY KEY,
    "conversation_id" TEXT REFERENCES "conversation" ("id"),
    "identity_id" TEXT NOT NULL REFERENCES "identity" ("id"),
    "direction" TEXT NOT NULL CHECK ("direction" IN ('in', 'out')),
    "status" TEXT NOT NULL CHECK ("status" IN ('draft', 'sending', 'sent', 'manual-sent', 'failed')),
    "subject" TEXT NOT NULL DEFAULT '',
    "body" TEXT NOT NULL,
    "why" TEXT NOT NULL DEFAULT '',
    "created_at" TEXT NOT NULL,
    "created_by" TEXT NOT NULL,
    "updated_at" TEXT NOT NULL,
    "updated_by" TEXT NOT NULL,
    "sent_at" TEXT,
    "sent_by" TEXT,
    "source_ref" TEXT UNIQUE
  );
  CREATE INDEX "message_conversation_idx" ON "message" ("conversation_id");
  CREATE INDEX "message_identity_idx" ON "message" ("identity_id");
  CREATE INDEX "message_status_idx" ON "message" ("status", "created_at");

  -- Append-only in effect: nothing in the store updates or deletes a row.
  -- "before" and "after" are JSON snapshots, and must never hold a secret (the
  -- Gmail refresh token arrives with step 2 and is kept out of here by design).
  CREATE TABLE "audit" (
    "id" INTEGER PRIMARY KEY AUTOINCREMENT,
    "at" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "before" TEXT,
    "after" TEXT
  );
  CREATE INDEX "audit_at_idx" ON "audit" ("at");
  `,

  // 1 ── what the owner deleted from the carry.
  //
  // The Outbox carry is re-run until the Outbox is retired, and finds an entry
  // again by `message.source_ref`. A deleted draft has no row left to find, so
  // without this the next run would create it again. One row per deleted carried
  // draft, keyed by the same `outbox:<id>`; the carry skips what is listed here.
  // Never read for anything else, and never deleted from.
  `
  CREATE TABLE "outbox_tombstone" (
    "source_ref" TEXT PRIMARY KEY,
    "deleted_at" TEXT NOT NULL,
    "deleted_by" TEXT NOT NULL
  );
  `,

  // 2 ── Gmail: one mailbox, and the columns a received message needs.
  //
  // ── THE MAILBOX IS ONE ROW AND THE ONLY HOME OF THE TOKEN ──────────────
  // `refresh_token` is the key that can read, send and relabel the owner's mail. It
  // lives here and nowhere else: no route returns it (the status shape has no
  // field for it), and the audit log never records it (the connect and
  // disconnect entries carry the address and the granted scopes only). It is NULL
  // after a disconnect, which is also how "connected" is decided. NOT encrypted
  // at the application level, on purpose: the only place a key for that could
  // live is the install's secrets file, which whoever can deploy code that reads
  // this store can already decrypt.
  //
  // `history_id` is the CURSOR, Gmail's own position in the mailbox's change
  // history, and it is the truth: a push is only a hint that it moved. It is NULL
  // until the first fill completes, which is how a mailbox with no cursor is told
  // from one that has caught up.
  //
  // `job` is the resumable work a Worker invocation cannot finish in one go (the
  // first fill, and a resync after the cursor went stale), as JSON: its query, its
  // page token and what is left to do. It exists because a subrequest budget is a
  // hard limit, so a thirty-day fill is many short runs and not one long one.
  //
  // `push_seq` and `synced_seq` are how "changes are pending" survives a push
  // that arrives DURING a sync: a push bumps the first, a sync that starts at
  // seq N and completes records N in the second, and anything higher is still
  // owed. A single flag would be cleared by the sync that had not seen the push.
  //
  // `push_suspect_at` is set by the daily pass when it found new mail although no
  // push had arrived for a day, which means pushes are broken. A later push
  // clears it by being newer.
  //
  // ── A CONVERSATION'S MAILBOX IS WHAT MAKES IT A GMAIL ONE ──────────────
  // `conversation.mailbox_id` is NULL for a manual conversation (a text, a DM,
  // the carried Outbox entries). A Gmail thread is unique per mailbox, and a
  // manual conversation must never be found as a Gmail thread or the reverse, so
  // everything that looks up a manual conversation filters on NULL.
  //
  // ── WHAT A RECEIVED MESSAGE ADDS ───────────────────────────────────────
  // `gmail_id` is unique per mailbox, which is what makes every ingest an upsert
  // and a duplicate push store one message. `labels` is Gmail's label ids as JSON:
  // the envelope facts (category tab, whether it is unread, whether it is in the
  // Inbox) are all in it, and read and closed state are DERIVED from it (migration 3),
  // so nothing about them is stored twice. `from_header`, `to_header` and
  // `cc_header` are what the sender wrote, decoded for reading; the people are
  // in `participant` and `identity`, which is what queries use.
  `
  CREATE TABLE "mailbox" (
    "id" TEXT PRIMARY KEY,
    "kind" TEXT NOT NULL CHECK ("kind" IN ('gmail')),
    "address" TEXT NOT NULL,
    "refresh_token" TEXT,
    "scopes" TEXT NOT NULL DEFAULT '',
    "history_id" TEXT,
    "watch_expiry" TEXT,
    "connected_at" TEXT NOT NULL,
    "connected_by" TEXT NOT NULL,
    "last_push_at" TEXT,
    "last_sync_at" TEXT,
    "last_error" TEXT,
    "last_error_at" TEXT,
    "last_resync_at" TEXT,
    "retry_count" INTEGER NOT NULL DEFAULT 0,
    "push_seq" INTEGER NOT NULL DEFAULT 0,
    "synced_seq" INTEGER NOT NULL DEFAULT 0,
    "push_suspect_at" TEXT,
    "job" TEXT,
    UNIQUE ("kind", "address")
  );

  ALTER TABLE "conversation" ADD COLUMN "mailbox_id" TEXT REFERENCES "mailbox" ("id");
  ALTER TABLE "conversation" ADD COLUMN "gmail_thread_id" TEXT;
  CREATE UNIQUE INDEX "conversation_thread_idx" ON "conversation" ("mailbox_id", "gmail_thread_id")
    WHERE "gmail_thread_id" IS NOT NULL;

  ALTER TABLE "message" ADD COLUMN "mailbox_id" TEXT REFERENCES "mailbox" ("id");
  ALTER TABLE "message" ADD COLUMN "gmail_id" TEXT;
  ALTER TABLE "message" ADD COLUMN "rfc_message_id" TEXT;
  ALTER TABLE "message" ADD COLUMN "in_reply_to" TEXT;
  ALTER TABLE "message" ADD COLUMN "from_header" TEXT NOT NULL DEFAULT '';
  ALTER TABLE "message" ADD COLUMN "to_header" TEXT NOT NULL DEFAULT '';
  ALTER TABLE "message" ADD COLUMN "cc_header" TEXT NOT NULL DEFAULT '';
  ALTER TABLE "message" ADD COLUMN "sender_date" TEXT;
  ALTER TABLE "message" ADD COLUMN "snippet" TEXT NOT NULL DEFAULT '';
  ALTER TABLE "message" ADD COLUMN "body_truncated" INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE "message" ADD COLUMN "attachments" TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE "message" ADD COLUMN "labels" TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE "message" ADD COLUMN "list_unsubscribe" INTEGER NOT NULL DEFAULT 0;
  CREATE UNIQUE INDEX "message_gmail_idx" ON "message" ("mailbox_id", "gmail_id")
    WHERE "gmail_id" IS NOT NULL;
  `,

  // 3 ── read and closed: who, and when.
  //
  // ── THESE ARE STAMPS, NOT THE STATE, FOR AN EMAIL CONVERSATION ─────────
  // Gmail's labels are the truth there: a conversation is unread while any message
  // carries UNREAD and open while any carries INBOX, derived on every read from
  // `message.labels`. These columns only say WHO made the last change and WHEN, so
  // the page can say "read by Tessa" or "archived in Gmail". Every place that
  // writes a message's labels keeps the stamps true to them: a message with UNREAD
  // has no read stamp, one without has one; the same for INBOX and closed. They
  // are written across the whole conversation,
  // so there is no message-level state that disagrees with the conversation's.
  //
  // ── FOR A MANUAL CONVERSATION THEY ARE THE WHOLE STATE ──────────────────
  // A text or a DM has no Gmail side, so its read and closed state is these
  // columns alone: unread while a non-draft message has no read stamp, open while
  // one has no closed stamp. Everything on such a conversation is something the owner
  // sent and marked sent by hand, so nothing is owed on it: it is filed read and
  // closed, which is Gmail's rule for a sent-only conversation too. Reopening it,
  // or closing it again, is the inbox's alone.
  //
  // NULL means unread, or open. A draft carries neither stamp and never counts.
  //
  // ── THE BACKFILL ────────────────────────────────────────────────────────
  // A message already held is stamped as Gmail has it, by `gmail`, at the time the
  // inbox stored it (that is when the inbox learned it, and Gmail's own time for
  // the change is not known); a message marked sent by hand is stamped read and
  // closed by whoever marked it, at the time it was sent (or filed, when no time
  // was recorded). Without this, every held message would read as unread and open
  // on the first deploy.
  `
  ALTER TABLE "message" ADD COLUMN "read_at" TEXT;
  ALTER TABLE "message" ADD COLUMN "read_by" TEXT;
  ALTER TABLE "message" ADD COLUMN "closed_at" TEXT;
  ALTER TABLE "message" ADD COLUMN "closed_by" TEXT;

  UPDATE "message" SET
    "read_at" = CASE WHEN EXISTS (SELECT 1 FROM json_each("message"."labels") WHERE "value" = 'UNREAD')
                     THEN NULL ELSE "created_at" END,
    "read_by" = CASE WHEN EXISTS (SELECT 1 FROM json_each("message"."labels") WHERE "value" = 'UNREAD')
                     THEN NULL ELSE 'gmail' END,
    "closed_at" = CASE WHEN EXISTS (SELECT 1 FROM json_each("message"."labels") WHERE "value" = 'INBOX')
                       THEN NULL ELSE "created_at" END,
    "closed_by" = CASE WHEN EXISTS (SELECT 1 FROM json_each("message"."labels") WHERE "value" = 'INBOX')
                       THEN NULL ELSE 'gmail' END
  WHERE "gmail_id" IS NOT NULL;

  UPDATE "message" SET
    "read_at" = coalesce("sent_at", "created_at"),
    "read_by" = coalesce("sent_by", "created_by"),
    "closed_at" = coalesce("sent_at", "created_at"),
    "closed_by" = coalesce("sent_by", "created_by")
  WHERE "gmail_id" IS NULL AND "status" != 'draft';
  `,

  // 4 ── sending: what a draft is held to, and where a reply goes.
  //
  // ── `rev` IS HOW A SEND NAMES WHAT IT WAS SHOWN ────────────────────────
  // Every edit of a draft adds one. A send carries the revision its author saw, and
  // the claim that moves the draft to `sending` is conditional on it, so a draft
  // edited between the screen and the press (by the other of the owner and Claude, or
  // from another tab) is refused with a 409 and shown again, never sent with words
  // nobody read. Nothing but a draft is ever edited, so it is 0 on every other row.
  // It is a counter and not a hash because the store is synchronous SQL and a counter
  // cannot collide.
  //
  // ── `reply_to_header` IS NULL UNTIL IT IS KNOWN ────────────────────────
  // A reply goes to the newest inbound message's Reply-To, else its From, and
  // nothing recorded it before this migration. NULL is "not recorded" (every message
  // stored before this migration), '' is "has none", and anything else is the header
  // as written, decoded. A message stored before is read back from Gmail the first
  // time a reply is drafted on its conversation (Mailroom.createDraft), because the
  // difference between the From and the Reply-To of a form-handling service is the
  // difference between answering the customer and answering the machine.
  `
  ALTER TABLE "message" ADD COLUMN "rev" INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE "message" ADD COLUMN "reply_to_header" TEXT;
  `,

  // 5 ── a contact's Client.
  //
  // ── AN ID, WITH NOTHING TO HOLD IT TO ───────────────────────────────────
  // `client_id` is the id of a Client in the Clients part's store, which owns Clients
  // and is the only place that can say one exists. There is no foreign key and
  // there cannot be: the two live in different stores. What stands in for one is
  // the Client directory (src/clients.ts), which the Worker asks before it writes
  // an assignment, so an id the part does not list is refused and nothing here
  // points at a Client that was never there. Nothing deletes a Client today, so a
  // dangling id needs a deletion that does not exist yet; if one is ever built,
  // that is where it has to answer for these.
  //
  // It is NULL for most contacts and stays NULL unless somebody sets it: the owner
  // or the agent, by an explicit assignment, which is audited with its actor. Nothing
  // sets it by matching an address; a suggestion is computed and shown, and takes
  // effect only when it is accepted, which is an assignment like any other (nothing
  // here attaches anything to a Client by matching on an address). A contact belongs
  // to at most one Client, because nothing asked for people shared across Clients.
  //
  // `client_set_by` and `client_set_at` say who assigned it and when, and are
  // NULL exactly when `client_id` is. A merge that hands the survivor the other
  // contact's Client carries these across with it.
  `
  ALTER TABLE "contact" ADD COLUMN "client_id" INTEGER;
  ALTER TABLE "contact" ADD COLUMN "client_set_by" TEXT;
  ALTER TABLE "contact" ADD COLUMN "client_set_at" TEXT;
  CREATE INDEX "contact_client_idx" ON "contact" ("client_id") WHERE "client_id" IS NOT NULL;
  `,

  // 6 ── Claude's sending: the switch and the instruction a send carries.
  //
  // ── `setting` IS A KEY AND A VALUE, AND ABSENT MEANS OFF ────────────────
  // The one setting is `claude_sending`, 'on' or 'off'. No row is "off": a store that
  // has never been touched, and one restored from a copy that predates this, both leave
  // Claude unable to send, so turning it on is always something the owner did and the audit
  // says when. `updated_by` is the address that flipped it, which only the owner can.
  //
  // ── THE INSTRUCTION IS THREE COLUMNS ON THE MESSAGE ─────────────────────
  // A Claude send is the draft itself moving through claimed to sent, so the draft it
  // came from and the message that went out are one row, and the instruction lives on
  // it: what the owner said (`instruction_text`), where (`instruction_where`) and when
  // (`instruction_at`, as Claude states it). The three are NULL together, and they are
  // written at the CLAIM, before Gmail is asked, so a send whose outcome is never known
  // still carries the words it went out on. They are cleared again when the claim is
  // released or the owner says it did not go out, because an instruction covers one attempt
  // and not the draft for ever. (The audit keeps every one.) Nothing is added to
  // `message.status`: SQLite cannot alter its CHECK, and it already names every status.
  `
  CREATE TABLE "setting" (
    "key" TEXT PRIMARY KEY,
    "value" TEXT NOT NULL,
    "updated_at" TEXT NOT NULL,
    "updated_by" TEXT NOT NULL
  );

  ALTER TABLE "message" ADD COLUMN "instruction_text" TEXT;
  ALTER TABLE "message" ADD COLUMN "instruction_where" TEXT;
  ALTER TABLE "message" ADD COLUMN "instruction_at" TEXT;
  `,

  // 7 ── notifications: the owner's devices, and whether a message owes one.
  //
  // ── A DEVICE IS ONE BROWSER WHERE THE OWNER TURNED NOTIFICATIONS ON ─────────
  // `endpoint` is the address the browser's push service gave it, and is unique, so
  // turning notifications on again in the same browser updates its row instead of
  // adding a second. `p256dh` and `auth` are the browser's two keys, which every
  // notification is encrypted to; no route returns them and the audit never records
  // them (nor the address). `label` is read from the browser that turned it on. The
  // last delivery and the last failure are stamps, so Settings can say which device
  // has stopped; a device the push service says is gone is deleted, and the audit
  // says it went. `last_outcome` is how the last failure was read (refused, failed,
  // too-large), so Settings offers "turn notifications on again" only for a refusal.
  // `delivered` and `failed` count every answer, for the first
  // week's comparison the runbook asks for.
  //
  // ── TWO MARKS ON A MESSAGE, NOT A TABLE ─────────────────────────────────
  // `notify` is NULL (never owed: every message stored before this, and everything
  // the rule turned down or never asked about), 'owed' (the rule said yes when the
  // sync stored it), then 'sent' or 'dropped' (owed past the hour, or with nowhere to
  // send it). `notified_at` is when it stopped being owed. The message is already the
  // unit stored once, so these are all the record one email, one notification needs.
  // Nothing stored before this deploy reads as owed, so the deploy notifies about
  // nothing old.
  `
  CREATE TABLE "device" (
    "id" TEXT PRIMARY KEY,
    "endpoint" TEXT NOT NULL UNIQUE,
    "p256dh" TEXT NOT NULL,
    "auth" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "added_at" TEXT NOT NULL,
    "added_by" TEXT NOT NULL,
    "last_delivered_at" TEXT,
    "last_failed_at" TEXT,
    "last_failure" TEXT,
    "last_outcome" TEXT,
    "delivered" INTEGER NOT NULL DEFAULT 0,
    "failed" INTEGER NOT NULL DEFAULT 0
  );

  ALTER TABLE "message" ADD COLUMN "notify" TEXT CHECK ("notify" IN ('owed', 'sent', 'dropped'));
  ALTER TABLE "message" ADD COLUMN "notified_at" TEXT;
  CREATE INDEX "message_notify_idx" ON "message" ("notify") WHERE "notify" = 'owed';
  `,

  // 8 ── a second kind of mailbox, fed by Cloudflare.
  //
  // ── THE MAILBOX TABLE IS REBUILT, BECAUSE SQLITE CANNOT ALTER A CHECK ───
  // Migration 2 wrote `kind IN ('gmail')`. A second kind needs the table made again, and `conversation.mailbox_id`,
  // `message.mailbox_id` (and `arrival_owed`, below) reference it. How it is done, and why in this order, because the
  // textbook order fails here (found by running it with the checks enforced, which is how a Durable Object's SQLite runs):
  //   - `PRAGMA foreign_keys = OFF` does nothing: the whole `exec` is one transaction and SQLite ignores that pragma
  //     inside one. `PRAGMA defer_foreign_keys = ON` is what holds: the checks wait for the commit (and the pragma switches
  //     itself off there).
  //   - The textbook rebuild (create a new table, copy into it, drop the old one, rename the new) FAILS at the commit with
  //     "FOREIGN KEY constraint failed": dropping the old table counts a violation for every row that pointed at it, and only
  //     a row inserted into a table NAMED `mailbox` takes one off again, which the copy into the differently named new table
  //     never does. So the rows are copied aside first, the old table dropped, the new one created under its own name, and the
  //     rows put back into it; each insert settles the references to that row, and nothing is left at the commit. The ids are
  //     copied as they were.
  //   - Dropping a parent also deletes its rows first, and a foreign key with an ON DELETE action would act on that. Neither
  //     reference has one (the default is no action), so no child row is touched. test/schema.test.ts runs this over a store
  //     holding a Gmail mailbox, a conversation and a message that point at it, with the checks enforced, and finds them all.
  // The existing Gmail row is copied column for column, token and cursor included, and gets the defaults of the two new columns.
  // Nothing else about it changes.
  //
  // ── WHAT A CLOUDFLARE MAILBOX USES OF THE ROW ───────────────────────────
  // `display_name` is the mark on its conversations (the business's name); `last_arrival_at` is when mail last arrived
  // for it. The existing `last_error` and `last_error_at` are its last FILING error (a message kept in the bucket that the
  // inbox could not file), and `connected_at` and `connected_by` are when mail first arrived and the actor then, as
  // for Gmail. It never has a token, a cursor or a job. Cloudflare mailboxes are declared in the deploy config and the
  // row is made the first time mail arrives for one; nothing adds one from the page.
  //
  // ── WHAT A CLOUDFLARE CONVERSATION AND MESSAGE ADD ──────────────────────
  // `conversation.subject_key` is the subject as threading compares it (Re: and Fwd: stripped, lower case), kept so
  // rule 2 of threading is one indexed read and not a scan. `conversation.sort` is the assistant's sort, NULL until
  // something sorts it; a later migration's code writes it, and the queue already reads it (Bulk for a Cloudflare mailbox is the
  // sort: spam, promotional or newsletter).
  //
  // `message.arrival_key` is what makes a delivery that happens twice store one message: the Message-ID
  // as written (with its brackets), or `hash:` and the SHA-256 of the raw bytes for a message that has none. Unique per
  // mailbox. It is NOT `rfc_message_id`, which Gmail mail also fills and where one Message-ID can be on two Gmail
  // messages (a note to oneself), so a unique index there would refuse real mail. `message.raw_key` is the object in
  // the raw-mail bucket holding the message as it came, for the script and for a later look; NULL on everything else.
  //
  // ── `arrival_owed` IS WHAT THE ALARM FILES ──────────────────────────────
  // The entrance writes the raw copy to the bucket FIRST and then asks the store to file it. When filing fails
  // (the parser threw, the write failed) one row here says which raw copy is owed, with the envelope and the arrival
  // time the Worker saw, and the Durable Object's alarm files it later with a backoff, from the kept copy. Deleted in the
  // same transaction as the filing it was for. A sender is never asked to send twice because the inbox hiccuped.
  // A copy that still cannot be filed after a bounded number of attempts is GIVEN UP ON (`gave_up_at`): the row stays, so
  // the mailbox keeps saying it holds unfiled mail, and the raw copy is kept, but nothing retries it. A mailbox's
  // `last_error` is cleared when no row is left for it.
  `
  PRAGMA defer_foreign_keys = ON;

  CREATE TABLE "mailbox_copy" AS SELECT * FROM "mailbox";
  DROP TABLE "mailbox";

  CREATE TABLE "mailbox" (
    "id" TEXT PRIMARY KEY,
    "kind" TEXT NOT NULL CHECK ("kind" IN ('gmail', 'cloudflare')),
    "address" TEXT NOT NULL,
    "refresh_token" TEXT,
    "scopes" TEXT NOT NULL DEFAULT '',
    "history_id" TEXT,
    "watch_expiry" TEXT,
    "connected_at" TEXT NOT NULL,
    "connected_by" TEXT NOT NULL,
    "last_push_at" TEXT,
    "last_sync_at" TEXT,
    "last_error" TEXT,
    "last_error_at" TEXT,
    "last_resync_at" TEXT,
    "retry_count" INTEGER NOT NULL DEFAULT 0,
    "push_seq" INTEGER NOT NULL DEFAULT 0,
    "synced_seq" INTEGER NOT NULL DEFAULT 0,
    "push_suspect_at" TEXT,
    "job" TEXT,
    "display_name" TEXT NOT NULL DEFAULT '',
    "last_arrival_at" TEXT,
    UNIQUE ("kind", "address")
  );

  INSERT INTO "mailbox" ("id", "kind", "address", "refresh_token", "scopes", "history_id", "watch_expiry",
    "connected_at", "connected_by", "last_push_at", "last_sync_at", "last_error", "last_error_at", "last_resync_at",
    "retry_count", "push_seq", "synced_seq", "push_suspect_at", "job")
  SELECT "id", "kind", "address", "refresh_token", "scopes", "history_id", "watch_expiry",
    "connected_at", "connected_by", "last_push_at", "last_sync_at", "last_error", "last_error_at", "last_resync_at",
    "retry_count", "push_seq", "synced_seq", "push_suspect_at", "job"
  FROM "mailbox_copy";

  DROP TABLE "mailbox_copy";

  ALTER TABLE "conversation" ADD COLUMN "subject_key" TEXT;
  ALTER TABLE "conversation" ADD COLUMN "sort" TEXT CHECK ("sort" IN ('customer', 'spam', 'promotional', 'newsletter'));
  CREATE INDEX "conversation_subject_idx" ON "conversation" ("mailbox_id", "subject_key") WHERE "subject_key" IS NOT NULL;

  ALTER TABLE "message" ADD COLUMN "arrival_key" TEXT;
  ALTER TABLE "message" ADD COLUMN "raw_key" TEXT;
  CREATE UNIQUE INDEX "message_arrival_idx" ON "message" ("mailbox_id", "arrival_key") WHERE "arrival_key" IS NOT NULL;
  CREATE INDEX "message_rfc_idx" ON "message" ("mailbox_id", "rfc_message_id") WHERE "rfc_message_id" IS NOT NULL;

  CREATE TABLE "arrival_owed" (
    "raw_key" TEXT PRIMARY KEY,
    "mailbox_id" TEXT NOT NULL REFERENCES "mailbox" ("id"),
    "envelope_from" TEXT NOT NULL,
    "envelope_to" TEXT NOT NULL,
    "received_at" TEXT NOT NULL,
    "owed_at" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_try_at" TEXT NOT NULL,
    "last_error" TEXT,
    "gave_up_at" TEXT
  );
  `,

  // 9 ── the assistant on a Cloudflare mailbox.
  //
  // ── WHETHER IT RUNS IS ON THE MAILBOX ROW ───────────────────────────────
  // `mailbox.assistant` is 1 when the assistant runs on that mailbox. It starts as the deploy config declares
  // (`assistant: true` on the declared mailbox, src/cloudflare/declared.ts) and follows the declaration for as long as
  // `assistant_set_by` is NULL; the first time the owner flips the switch it is stamped with who and when, and from then on
  // the switch decides, so a redeploy never turns back on what the owner turned off. A Gmail row is always 0 and nothing reads it
  // for one: the assistant refuses any conversation whose mailbox is not a Cloudflare one that says it runs.
  //
  // ── A SORT KNOWS WHO MADE IT ────────────────────────────────────────────
  // `conversation.sort` is migration 8's. `sort_by` is the actor that last set it (`assistant`, the owner's address, or
  // `agent:` and a token) and `sort_at` when. The assistant sorts again on each new message EXCEPT on a conversation whose
  // `sort_by` is somebody else, which is how a sort the owner set sticks.
  //
  // `assist_failed_at` and `assist_failed_reason` are set on a conversation the assistant gave up on (no key, a model
  // outage past its retries, a draft it could not write): it stays in the Inbox with no sort, says so, and the owner was
  // notified anyway. A later successful pass, or somebody setting the sort, clears them. `assist_note` and `assist_note_at` are a
  // line for the owner that the assistant leaves when a follow-up came in and the draft waiting was not its to change (the owner edited it):
  // each pass writes or clears it, and the screen shows it over the messages only while a draft waits.
  //
  // ── ASSIST_OWED IS THE WORK THE ALARM DOES ──────────────────────────────
  // Filing a message in a mailbox the assistant runs on writes one row here IN THE SAME TRANSACTION as the message, so a
  // message is never filed without its sorting being owed, and the alarm does it (the entrance never waits on a model).
  // (Not for a message from the mailbox's own address: nothing sorts or answers our own mail.) Keyed by the message, so one
  // message owes once. `owed_at` is when Cloudflare's handler received the message, which is what the 50 minutes before the
  // assistant gives up are counted from (so the notification for a message it gave up on is still inside the hour); for a draft
  // asked for by setting a sort it is when it was asked. `notify` is 1 for a message that arrived (its sort ends in a
  // notification if it is a customer's) and 0 for a draft the owner or Claude asked for by setting the sort to customer (the owner is
  // looking, so nothing is sent to their phone). A failed call counts an attempt and moves `next_try_at`; there is no
  // "gave up" state here: giving up deletes the row and writes the failure on the conversation, in one transaction, which
  // is also the one that applies a success. That one transaction is what stops a retry from drafting twice: a draft
  // exists only when the row that asked for it was deleted by the same commit.
  //
  // ── USAGE IS ONE ROW PER CALL TO THE MODEL ──────────────────────────────
  // Whatever the call came to, including the ones that failed (zero tokens: the API answered with no usage) and the ones
  // that answered with something unreadable (billed, so their tokens are here). `outcome` is `ok`, `error` or
  // `unreadable`. Claude's script sums the rows over a period for the first week's report; nothing here is a price.
  //
  // ── THE KNOWLEDGE BASE'S SHAPE (READ BY NOTHING NOW) ───────────────────────────────
  // The knowledge base moved to the knowledge app (packages/knowledge; docs/adr/0002). These tables are left exactly as they are: the store of live mail is never
  // migrated for it, and going back is redeploying the previous builds. Migrations are appended, never edited, so what follows describes them as they were made.
  // `knowledge_entry` is per mailbox: a title, a body, `status` (`active` is what the assistant reads, `proposed` is what
  // Claude suggested and the owner has not approved, `removed` is kept and read by nobody) and who proposed it. `source_ref`
  // is unique and is how a one-time carry from an earlier app was made idempotent (`<source>:<id>`). `knowledge_version`
  // is append-only: every version of an entry's title and body, who wrote it and when, never updated and never deleted.
  // Empty is fine: the assistant drafts without it, conservatively, and says what was missing.
  `
  ALTER TABLE "mailbox" ADD COLUMN "assistant" INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE "mailbox" ADD COLUMN "assistant_set_by" TEXT;
  ALTER TABLE "mailbox" ADD COLUMN "assistant_set_at" TEXT;

  ALTER TABLE "conversation" ADD COLUMN "sort_by" TEXT;
  ALTER TABLE "conversation" ADD COLUMN "sort_at" TEXT;
  ALTER TABLE "conversation" ADD COLUMN "assist_failed_at" TEXT;
  ALTER TABLE "conversation" ADD COLUMN "assist_failed_reason" TEXT;
  ALTER TABLE "conversation" ADD COLUMN "assist_note" TEXT;
  ALTER TABLE "conversation" ADD COLUMN "assist_note_at" TEXT;

  CREATE TABLE "assist_owed" (
    "message_id" TEXT PRIMARY KEY REFERENCES "message" ("id"),
    "conversation_id" TEXT NOT NULL REFERENCES "conversation" ("id"),
    "mailbox_id" TEXT NOT NULL REFERENCES "mailbox" ("id"),
    "owed_at" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_try_at" TEXT NOT NULL,
    "last_error" TEXT,
    "notify" INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX "assist_owed_conversation_idx" ON "assist_owed" ("conversation_id");

  CREATE TABLE "assistant_usage" (
    "id" INTEGER PRIMARY KEY AUTOINCREMENT,
    "at" TEXT NOT NULL,
    "mailbox_id" TEXT NOT NULL,
    "conversation_id" TEXT NOT NULL,
    "message_id" TEXT NOT NULL,
    "operation" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "input_tokens" INTEGER NOT NULL DEFAULT 0,
    "output_tokens" INTEGER NOT NULL DEFAULT 0,
    "outcome" TEXT NOT NULL CHECK ("outcome" IN ('ok', 'error', 'unreadable')),
    "error" TEXT
  );
  CREATE INDEX "assistant_usage_at_idx" ON "assistant_usage" ("at");

  CREATE TABLE "knowledge_entry" (
    "id" TEXT PRIMARY KEY,
    "mailbox_id" TEXT NOT NULL REFERENCES "mailbox" ("id"),
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "status" TEXT NOT NULL CHECK ("status" IN ('active', 'proposed', 'removed')),
    "proposed_by" TEXT,
    "created_at" TEXT NOT NULL,
    "created_by" TEXT NOT NULL,
    "updated_at" TEXT NOT NULL,
    "updated_by" TEXT NOT NULL,
    "source_ref" TEXT UNIQUE
  );
  CREATE INDEX "knowledge_entry_mailbox_idx" ON "knowledge_entry" ("mailbox_id", "status");

  CREATE TABLE "knowledge_version" (
    "seq" INTEGER PRIMARY KEY AUTOINCREMENT,
    "entry_id" TEXT NOT NULL REFERENCES "knowledge_entry" ("id"),
    "by" TEXT NOT NULL,
    "at" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL
  );
  CREATE INDEX "knowledge_version_entry_idx" ON "knowledge_version" ("entry_id", "seq");
  `,

  // 10 ── the draft chat and a proposed change.
  //
  // ── THE DRAFT CHAT IS KEPT PER DRAFT ────────────────────────────────────
  // `draft_chat` has one row per turn: the owner's words (`instruction`, NULL on a note the assistant left by itself over a
  // draft that was not its to change), what the assistant answered (`note`), whether the turn changed the draft
  // (`revised`) and from which revision to which (`rev_before`, `rev_after`). Keyed by the draft's message id with no
  // foreign key on purpose: a draft that is deleted takes its chat with it in the same transaction (store.deleteDraft), and
  // a draft that is sent keeps its turns, which nothing reads. A turn is only ever added, never edited. `by` is who asked
  // (the owner's address) or `assistant` for its own note.
  //
  // ── A PROPOSED CHANGE NAMES THE ENTRY IT WOULD CHANGE ───────────────────
  // `knowledge_entry.replaces` is set on a proposal that is a change to an entry (Claude's, through the script) and holds
  // the id of that entry. Approving it applies the proposal's title and body to that entry as an edit by the owner (a new
  // version, so the history shows the change) and removes the proposal. A proposal that adds an entry has none.
  //
  // `conversation.assist_note` and `assist_note_at` (migration 9) are no longer written: the sentence they held ("a new message
  // came in over a draft that was not the assistant's") is a turn of the draft's chat now. They stay, empty, because dropping a
  // column is its own one-way change.
  `
  CREATE TABLE "draft_chat" (
    "seq" INTEGER PRIMARY KEY AUTOINCREMENT,
    "draft_id" TEXT NOT NULL,
    "at" TEXT NOT NULL,
    "by" TEXT NOT NULL,
    "instruction" TEXT,
    "note" TEXT NOT NULL,
    "revised" INTEGER NOT NULL DEFAULT 0,
    "rev_before" INTEGER NOT NULL,
    "rev_after" INTEGER
  );
  CREATE INDEX "draft_chat_draft_idx" ON "draft_chat" ("draft_id", "seq");

  ALTER TABLE "knowledge_entry" ADD COLUMN "replaces" TEXT;
  `,

  // 11 ── what the spam classifier said of a message. A Cloudflare mailbox's Inbox and Bulk follow the same rules as Gmail's, and the spam check is
  // a Cloudflare-hosted classifier model.
  //
  // Three nullable columns on `message` hold the facts: the probability that the message is unsolicited, the kind the classifier chose from
  // a closed list, and the model that said so. NULL means NOT JUDGED (the mailbox's switch was off, the binding was missing, the
  // call failed or timed out, a rule had already settled the mail, or a Client's people wrote) and is never folded into a low
  // score. What the score MEANS is code (`CLEF_JUNK_THRESHOLD` in src/queue.ts), so moving it is a deploy and not a migration.
  // Messages that came before are not backfilled.
  //
  // THE SORT COLUMNS ARE LEFT WHERE THEY ARE. `conversation.sort`, `sort_by` and `sort_at` (migrations 8 and 9) were the
  // assistant's sort of a conversation (customer, spam, promotional or newsletter). Nothing writes the assistant's sort any more;
  // what they hold now is a person's call (src/store/assist.ts `setSpam`): `sort` = 'spam' with `sort_by` the person's address is
  // the owner or Claude moving a conversation to Bulk, and a NULL `sort` with `sort_by` a person's address is moving it back to the
  // Inbox. A row the old assistant wrote (its `sort_by` is `assistant` or NULL) is read as no call at all. SQLite cannot alter the
  // CHECK that lists the four old words, which is why the column keeps its name and its list; a person's old 'promotional' or
  // 'newsletter' is still read as Bulk. `assist_owed` (migration 9) and `assist_failed_at`, `assist_failed_reason` are no longer
  // written or read either, and `assist_note` and `assist_note_at` stay as migration 10 left them: dropping a column or a table is
  // its own one-way change, and nothing here needs it.
  `
  ALTER TABLE "message" ADD COLUMN "clef_junk" REAL;
  ALTER TABLE "message" ADD COLUMN "clef_category" TEXT;
  ALTER TABLE "message" ADD COLUMN "clef_model" TEXT;
  `,

  // 12 ── a contact's profile: the business they are with, their role there, and a note about them, and the revision that guards them.
  // (People in the space.) The three fields are what the owner knows about a person that
  // no address says; they are kept on the contact because a contact IS the person (an identity is one way to reach them).
  //
  // ── ONE-WAY, AND THE SMALLEST IT CAN BE ─────────────────────────────────
  // Four columns added to `contact`, each NOT NULL with a default, so no row is rewritten or touched by the migration and every contact starts with
  // empty fields and revision 0. No table, no index, no backfill. A build before this one refuses a store at version 13 (`migrate`, below), so the
  // earlier build must never be redeployed as it was, and a restore to the bookmark does not help (the new build migrates the restored store again).
  // How the deploy is undone is a build of the old code that keeps THIS entry in the list.
  //
  // `profile_rev` is the revision a write must name: it goes up by one when the three fields change, the contact is renamed, an address is split off it or a merge changes it, and never down
  // (an undone merge goes up too), so a screen read before any of that cannot write over it. Nothing else reads these columns but the space's
  // People (src/store/space.ts), the merge and its undo (src/store/store.ts); the inbox's own page does not show them.
  `
  ALTER TABLE "contact" ADD COLUMN "business" TEXT NOT NULL DEFAULT '';
  ALTER TABLE "contact" ADD COLUMN "role" TEXT NOT NULL DEFAULT '';
  ALTER TABLE "contact" ADD COLUMN "notes" TEXT NOT NULL DEFAULT '';
  ALTER TABLE "contact" ADD COLUMN "profile_rev" INTEGER NOT NULL DEFAULT 0;
  `,

  // 13 ── what Cloudflare reported of the mail the inbox sent as a Cloudflare mailbox. Cloudflare's Email Sending publishes an event for each
  // recipient of each message to a queue (delivered, deferred, bounced, failed, rejected, complained), and the Worker's queue handler
  // keeps each one here, one row each, never updated: the event id is the key, so a report delivered twice is one row.
  //
  // `provider_id` is the id Cloudflare gave the message when it accepted it (the binding's `messageId`), with no angle brackets;
  // the sent message is filed under `<that id>` as its `rfc_message_id`, so a message is matched to its reports by comparing the two
  // at READ time and not by a column written at arrival. That is on purpose: a report can arrive before the send has been filed
  // (the queue is fast, the filing is the next step), and a report that matches nothing yet is simply kept until it does.
  // `at` is the report's own timestamp (its metadata's eventTimestamp), `kept_at` is when this inbox wrote it. Nothing is stored
  // of the subject, the sender or the account: the message already holds those. `reason` is Cloudflare's words, cut short.
  //
  // This migration is the only change delivery reports make to the store; the message table is not touched, and nothing is dropped.
  `
  CREATE TABLE "delivery_event" (
    "event_id" TEXT PRIMARY KEY,
    "provider_id" TEXT NOT NULL,
    "recipient" TEXT NOT NULL,
    "state" TEXT NOT NULL CHECK ("state" IN ('delivered', 'deferred', 'bounced', 'failed', 'rejected', 'complained')),
    "terminal" INTEGER NOT NULL CHECK ("terminal" IN (0, 1)),
    "reason" TEXT NOT NULL DEFAULT '',
    "at" TEXT NOT NULL,
    "kept_at" TEXT NOT NULL
  );
  CREATE INDEX "delivery_event_provider_idx" ON "delivery_event" ("provider_id");
  `,

  // 14 ── several Gmail accounts (the owner may connect more than one).
  //
  // ── THE TABLE ALREADY HELD MANY ─────────────────────────────────────────
  // `mailbox` is unique on (kind, address), and the cursor, the watch, the job, the push counters and the error all live on the row, with every
  // conversation and message pointing at its row. Nothing about a second Gmail row needs a table or an index; the code that assumed one was code
  // (`mailboxRow()` meant "the first Gmail row"), and it now names a row. What is new is two small things on the row:
  //   - `grant_lapsed_at`: when Google said this account's grant is gone (invalid_grant: the app is in testing, so a grant ends after 7 days, or it was revoked).
  //     NULL while the grant works. Set by the first call that finds it gone, cleared by connecting the account again (or disconnecting it). It is what makes the
  //     inbox say, in words and by name, which account needs connecting again, instead of a sync error that reads like any other.
  //   - `display_name` (already there, '' for a Gmail row until now): the short label the account's conversations carry as a pill, the way a business mailbox's
  //     name does. The one existing account is given its label here ("northfield" for tessa@northfield.example; the part before the @ for a gmail.com address, the domain's
  //     first label for any other); a new one is labelled when it is connected (src/gmail/account.ts), and a row with none is shown by its address.
  //
  // ── ONE-WAY, AND THE SMALLEST IT CAN BE ─────────────────────────────────
  // One nullable column and one UPDATE of a single row; nothing dropped, no row rewritten. A build before this one refuses a store at version 15
  // (`migrate`, below), so never redeploy an older commit as it was: keep every migration in the list, undo by a build of the old code that still carries
  // this one, and take a bookmark (scripts/inbox.ts bookmark) before applying. Code that does not know several accounts also does not need to: it reads
  // the first row, and a store holding more only matters once a second account is connected.
  `
  ALTER TABLE "mailbox" ADD COLUMN "grant_lapsed_at" TEXT;

  UPDATE "mailbox" SET "display_name" =
    CASE WHEN instr("address", '@') = 0 THEN "address"
         WHEN lower("address") LIKE '%@gmail.com' THEN substr("address", 1, instr("address", '@') - 1)
         WHEN instr(substr("address", instr("address", '@') + 1), '.') = 0 THEN "address"
         ELSE substr(substr("address", instr("address", '@') + 1), 1,
                     instr(substr("address", instr("address", '@') + 1), '.') - 1) END
   WHERE "kind" = 'gmail' AND "display_name" = '';
  `,

  // 15 ── which calendar event a message is about (so that when one event is updated several times, Today and the Inbox show only the latest).
  // Google Calendar sends a new email per update and its subject carries the time, so each is a thread of its own. `event_key` is the event's identity
  // (the iCalendar UID, or the id inside the `eid` of Google Calendar's links: src/calendar-event.ts), `event_kind` is 'update' (an invitation or an
  // update) or 'cancel'. Both NULL for every other message. The older conversations of one event are closed when a newer one arrives
  // (`MailStore.supersededEvents`, the Mailroom's sweep), and the Gmail mail already stored is read again from Gmail once for its key (`Mailroom.keyStoredCalendarMail`); a message that pass found not to be calendar mail has `event_kind` 'none' and no key.
  //
  // ── ONE-WAY, AND THE SMALLEST IT CAN BE ─────────────────────────────────
  // Two nullable columns and a partial index; no row is rewritten. A build before this one refuses a store at version 16 (`migrate`, below), so never
  // redeploy an older commit as it was: keep every migration in the list, undo by a build of the old code that still carries this one, and take a
  // bookmark (scripts/inbox.ts bookmark) before applying.
  `
  ALTER TABLE "message" ADD COLUMN "event_key" TEXT;
  ALTER TABLE "message" ADD COLUMN "event_kind" TEXT;
  CREATE INDEX "message_event_idx" ON "message" ("mailbox_id", "event_key") WHERE "event_key" IS NOT NULL;
  `,

  // 16 ── a third kind of mailbox, fed by the Telegram bridge.
  //
  // ── ONE-WAY, AND THE ONE REBUILD OF `mailbox` SINCE MIGRATION 8 ─────────────────────────────────────
  // SQLite cannot alter a CHECK, and `kind IN ('gmail', 'cloudflare')` must become `('gmail', 'cloudflare', 'telegram')`. The table is made again exactly as
  // migration 8 did it, for the reasons its comment gives (read them before touching this): `PRAGMA defer_foreign_keys = ON`, the rows copied aside, the old table
  // dropped, the new one created under its own name and the rows put back, so the checks at the commit find every reference settled. Five tables point at `mailbox`
  // (`conversation`, `message`, `arrival_owed`, `assist_owed`, `knowledge_entry`) and none has an ON DELETE action, so no child row is touched. Every column is copied
  // by name, token and cursor and job included, and the three new ones take their defaults. A build before this one refuses a store at version 17 (`migrate`,
  // below), so never redeploy an older commit as it was: keep every migration in the list, undo by a build of the old code that still carries this one, and
  // take a bookmark (scripts/inbox.ts bookmark) before applying. test/schema.test.ts runs it over a store holding all three other kinds of row, with the checks enforced.
  //
  // ── WHAT A TELEGRAM MAILBOX USES OF THE ROW ──────────────────────────────────────────────────────────
  // One row for the owner's one account: `address` is their Telegram user id, `display_name` is "Telegram" (the pill). `history_id` holds Telegram's position for the account
  // (updates.getState: pts, qts, date, seq, as JSON), the cursor a reconnect catches up from; it is written in the SAME transaction as the batch it follows, so a
  // position never gets ahead of what is stored. `last_push_at` is when the bridge last pushed, `last_error` and `last_error_at` are what it last reported wrong
  // (the login ended). The three new columns: `checked_in_at`, written at most once a minute from the bridge's work requests (which are its heartbeat);
  // `bridge_state` and `bridge_state_at`, what the bridge last said of itself (live, catching-up, signed-out). A Gmail or Cloudflare row never has any of them.
  //
  // ── WHAT A TELEGRAM CONVERSATION, IDENTITY AND MESSAGE ADD ─────────────────────────────────────────
  // `conversation.telegram_chat_id` finds the conversation of a chat, unique per mailbox as a Gmail thread is. `telegram_person` holds what only Telegram knows of a person
  // an identity stands for, one row per Telegram identity (a table of its own, so the shared `identity` table keeps its shape): `bot` is 1 for a bot, which is what the
  // rule for automated senders reads (src/automated.ts) to file a bot's chat in Bulk (Telegram says which a user is), and `username` is shown only as a name, never as the
  // address (a username changes; the id does not). `message.telegram_msg_id` is Telegram's own id of the
  // message: a deletion for a person's chat or a small group names ids and no chat (their ids are one sequence for the account), so it is found by this and not by the
  // arrival key, which is `<chat id>:<message id>` and is what makes a push repeated after a timeout store one message. `edited_at` and `deleted_at` are the edit and
  // the deletion for everyone: an edit replaces the text, a deletion removes it and leaves the row.
  `
  PRAGMA defer_foreign_keys = ON;

  CREATE TABLE "mailbox_copy" AS SELECT * FROM "mailbox";
  DROP TABLE "mailbox";

  CREATE TABLE "mailbox" (
    "id" TEXT PRIMARY KEY,
    "kind" TEXT NOT NULL CHECK ("kind" IN ('gmail', 'cloudflare', 'telegram')),
    "address" TEXT NOT NULL,
    "refresh_token" TEXT,
    "scopes" TEXT NOT NULL DEFAULT '',
    "history_id" TEXT,
    "watch_expiry" TEXT,
    "connected_at" TEXT NOT NULL,
    "connected_by" TEXT NOT NULL,
    "last_push_at" TEXT,
    "last_sync_at" TEXT,
    "last_error" TEXT,
    "last_error_at" TEXT,
    "last_resync_at" TEXT,
    "retry_count" INTEGER NOT NULL DEFAULT 0,
    "push_seq" INTEGER NOT NULL DEFAULT 0,
    "synced_seq" INTEGER NOT NULL DEFAULT 0,
    "push_suspect_at" TEXT,
    "job" TEXT,
    "display_name" TEXT NOT NULL DEFAULT '',
    "last_arrival_at" TEXT,
    "assistant" INTEGER NOT NULL DEFAULT 0,
    "assistant_set_by" TEXT,
    "assistant_set_at" TEXT,
    "grant_lapsed_at" TEXT,
    "checked_in_at" TEXT,
    "bridge_state" TEXT CHECK ("bridge_state" IN ('live', 'catching-up', 'signed-out')),
    "bridge_state_at" TEXT,
    UNIQUE ("kind", "address")
  );

  INSERT INTO "mailbox" ("id", "kind", "address", "refresh_token", "scopes", "history_id", "watch_expiry",
    "connected_at", "connected_by", "last_push_at", "last_sync_at", "last_error", "last_error_at", "last_resync_at",
    "retry_count", "push_seq", "synced_seq", "push_suspect_at", "job", "display_name", "last_arrival_at",
    "assistant", "assistant_set_by", "assistant_set_at", "grant_lapsed_at")
  SELECT "id", "kind", "address", "refresh_token", "scopes", "history_id", "watch_expiry",
    "connected_at", "connected_by", "last_push_at", "last_sync_at", "last_error", "last_error_at", "last_resync_at",
    "retry_count", "push_seq", "synced_seq", "push_suspect_at", "job", "display_name", "last_arrival_at",
    "assistant", "assistant_set_by", "assistant_set_at", "grant_lapsed_at"
  FROM "mailbox_copy";

  DROP TABLE "mailbox_copy";

  ALTER TABLE "conversation" ADD COLUMN "telegram_chat_id" TEXT;
  CREATE UNIQUE INDEX "conversation_telegram_idx" ON "conversation" ("mailbox_id", "telegram_chat_id")
    WHERE "telegram_chat_id" IS NOT NULL;

  CREATE TABLE "telegram_person" (
    "identity_id" TEXT PRIMARY KEY REFERENCES "identity" ("id"),
    "bot" INTEGER NOT NULL CHECK ("bot" IN (0, 1)),
    "username" TEXT
  );

  ALTER TABLE "message" ADD COLUMN "telegram_msg_id" INTEGER;
  ALTER TABLE "message" ADD COLUMN "edited_at" TEXT;
  ALTER TABLE "message" ADD COLUMN "deleted_at" TEXT;
  CREATE INDEX "message_telegram_idx" ON "message" ("mailbox_id", "telegram_msg_id") WHERE "telegram_msg_id" IS NOT NULL;
  `,

  // 17 ── groups and channels.
  //
  // ── ONE-WAY, AND THE SMALLEST IT CAN BE ──────────────────────────────────────────────────────────────
  // Four nullable columns; no table is made again and no row is rewritten. A build before this one refuses a store at version 18 (`migrate`, below), so never redeploy an older commit
  // as it was: keep every migration in the list, undo by a build of the old code that still carries this one, and take a bookmark (scripts/inbox.ts bookmark) before applying.
  //
  // `conversation.telegram_kind` is what kind of chat a Telegram conversation is: 'user', 'bot', 'group' or 'channel'. NULL for the one-to-one conversations migration 16 made (a one-to-one
  // chat is whatever its person is: `telegram_person.bot`), which is why nothing is rewritten. `conversation.telegram_pts` is a supergroup's or a channel's own position (its pts, which
  // the account's position does not cover), written in the same transaction as the batch it follows; NULL for every other chat.
  // `telegram_person.chat` marks the identity that stands for a group or a channel ('group' or 'channel'), the contact the group's conversation is filed under; NULL for a person or a bot.
  // `message.telegram_to_me` is, for a message in a group from somebody else, 1 when it mentions the owner or replies to one of their messages and 0 when it does not; NULL
  // everywhere else. It is what Needs reply, ringing and reopening read, and is set once, when the message arrives.
  `
  ALTER TABLE "conversation" ADD COLUMN "telegram_kind" TEXT;
  ALTER TABLE "conversation" ADD COLUMN "telegram_pts" INTEGER;
  ALTER TABLE "telegram_person" ADD COLUMN "chat" TEXT;
  ALTER TABLE "message" ADD COLUMN "telegram_to_me" INTEGER;
  `,

  // 18 ── a fourth kind of mailbox, read and written over JMAP on the install's own mail server.
  //
  // ── ONE-WAY, AND THE THIRD REBUILD OF `mailbox` ─────────────────────────────────────────────────────────────────
  // SQLite cannot alter a CHECK, and `kind IN ('gmail', 'cloudflare', 'telegram')` must become `('gmail', 'cloudflare', 'telegram', 'jmap')`. The table is made again exactly as migrations 8 and 16
  // did it, for the reasons migration 8's comment gives (read them before touching this): `PRAGMA defer_foreign_keys = ON`, the rows copied aside, the old table dropped, the new one created under its
  // own name and the rows put back, so the checks at the commit find every reference settled. Five tables point at `mailbox` (`conversation`, `message`, `arrival_owed`, `assist_owed`,
  // `knowledge_entry`) and none has an ON DELETE action, so no child row is touched. Every column is copied by name, and the table gains NO column: a JMAP mailbox's push subscription is a `setting` row
  // (`jmap-push:<mailbox id>`), so a Gmail, Cloudflare or Telegram row comes out of this exactly as it went in. A build before this one refuses a store at version 19 (`migrate`, below), so never
  // redeploy an older commit as it was: keep every migration in the list, undo by a build of the old code that still carries this one, and take a bookmark (scripts/inbox.ts bookmark) before applying.
  // test/schema-jmap.test.ts runs it over a store holding all three other kinds of row, with the checks enforced.
  //
  // ── WHAT A JMAP MAILBOX USES OF THE ROW ─────────────────────────────────────────────────────────────────────────
  // One row per mailbox the deploy declares: `address` is its address, `display_name` the pill. `history_id` holds the server's state strings (the Email and Mailbox states, as JSON), the cursor a
  // sync continues from; it is written in the SAME transaction as the page it follows, so it never runs ahead of what is stored. `job` is a fill or a resync, as Gmail's is. `push_seq`, `synced_seq`,
  // `last_push_at`, `last_sync_at`, `last_error`, `last_error_at` and `retry_count` mean what they mean for Gmail. `grant_lapsed_at` is when the server refused the space's credential (nothing syncs or
  // sends for the mailbox until a deploy changes it). It never has a `refresh_token`: the credential is a secret of the Worker, not a row.
  //
  // ── WHAT A JMAP CONVERSATION AND MESSAGE ADD ────────────────────────────────────────────────────────────────────
  // `conversation.jmap_thread_id` and `message.jmap_id` are the server's own ids, each unique per mailbox as a Gmail thread and a Gmail id are (so every ingest is an upsert and a repeated sync stores a
  // message once). They are NOT Gmail's columns reused: every query that reads `gmail_id` or `gmail_thread_id` keeps meaning Gmail.
  `
  PRAGMA defer_foreign_keys = ON;

  CREATE TABLE "mailbox_copy" AS SELECT * FROM "mailbox";
  DROP TABLE "mailbox";

  CREATE TABLE "mailbox" (
    "id" TEXT PRIMARY KEY,
    "kind" TEXT NOT NULL CHECK ("kind" IN ('gmail', 'cloudflare', 'telegram', 'jmap')),
    "address" TEXT NOT NULL,
    "refresh_token" TEXT,
    "scopes" TEXT NOT NULL DEFAULT '',
    "history_id" TEXT,
    "watch_expiry" TEXT,
    "connected_at" TEXT NOT NULL,
    "connected_by" TEXT NOT NULL,
    "last_push_at" TEXT,
    "last_sync_at" TEXT,
    "last_error" TEXT,
    "last_error_at" TEXT,
    "last_resync_at" TEXT,
    "retry_count" INTEGER NOT NULL DEFAULT 0,
    "push_seq" INTEGER NOT NULL DEFAULT 0,
    "synced_seq" INTEGER NOT NULL DEFAULT 0,
    "push_suspect_at" TEXT,
    "job" TEXT,
    "display_name" TEXT NOT NULL DEFAULT '',
    "last_arrival_at" TEXT,
    "assistant" INTEGER NOT NULL DEFAULT 0,
    "assistant_set_by" TEXT,
    "assistant_set_at" TEXT,
    "grant_lapsed_at" TEXT,
    "checked_in_at" TEXT,
    "bridge_state" TEXT CHECK ("bridge_state" IN ('live', 'catching-up', 'signed-out')),
    "bridge_state_at" TEXT,
    UNIQUE ("kind", "address")
  );

  INSERT INTO "mailbox" ("id", "kind", "address", "refresh_token", "scopes", "history_id", "watch_expiry",
    "connected_at", "connected_by", "last_push_at", "last_sync_at", "last_error", "last_error_at", "last_resync_at",
    "retry_count", "push_seq", "synced_seq", "push_suspect_at", "job", "display_name", "last_arrival_at",
    "assistant", "assistant_set_by", "assistant_set_at", "grant_lapsed_at", "checked_in_at", "bridge_state", "bridge_state_at")
  SELECT "id", "kind", "address", "refresh_token", "scopes", "history_id", "watch_expiry",
    "connected_at", "connected_by", "last_push_at", "last_sync_at", "last_error", "last_error_at", "last_resync_at",
    "retry_count", "push_seq", "synced_seq", "push_suspect_at", "job", "display_name", "last_arrival_at",
    "assistant", "assistant_set_by", "assistant_set_at", "grant_lapsed_at", "checked_in_at", "bridge_state", "bridge_state_at"
  FROM "mailbox_copy";

  DROP TABLE "mailbox_copy";

  ALTER TABLE "conversation" ADD COLUMN "jmap_thread_id" TEXT;
  CREATE UNIQUE INDEX "conversation_jmap_thread_idx" ON "conversation" ("mailbox_id", "jmap_thread_id")
    WHERE "jmap_thread_id" IS NOT NULL;

  ALTER TABLE "message" ADD COLUMN "jmap_id" TEXT;
  CREATE UNIQUE INDEX "message_jmap_idx" ON "message" ("mailbox_id", "jmap_id")
    WHERE "jmap_id" IS NOT NULL;
  `,

  // 19 ── every mailbox has people.
  //
  // A mailbox is one person's (a Gmail account they connected) or a list's (a shared mailbox), and the inbox shows a person only the mailboxes they are on (src/queue.ts `canSee`). The people are rows of a table of their own,
  // `mailbox_person`: the mailbox, the person by their work address (the declaration's `people` address, which is the actor every write stamps; the address they sign in with is only how Access names them), and who put them there and when. A table and not a column, because a shared mailbox has several and a person may
  // be on several; and no foreign key to `mailbox`, because that table has been made again three times (migrations 8, 16 and 18) and a reference into it would have to be settled again by every one to come.
  //
  // ── ONE-WAY, AND WHAT IT FILLS ─────────────────────────────────────────────────────────────────────────────────
  // It adds a table and an index and rewrites nothing: no row of any other table is touched. A build before this one refuses a store at version 20 (`migrate`, below), so never redeploy an older commit as it was: keep every
  // migration in the list, undo by a build of the old code that still carries this one, and take a bookmark (scripts/inbox.ts bookmark) before applying. test/schema-people.test.ts runs it over a store with today's schema.
  //
  // It fills the one thing the store knows on its own: a Gmail account is its connector's (`connected_by`, the owner's address, since only the owner has ever connected one). The other kinds (a business mailbox, a mailbox on
  // the mail server, Telegram) are the declaration's to say, and the store has no declaration, so they are filled when the object starts, before it serves a request (`settleMailboxPeople`, src/store/people.ts): the people
  // the install declares, else the install's owner. So for an install with one owner every account the owner connected is theirs, and every declared business mailbox is shared with the owner alone, whatever the
  // order the migration and the first start happen in: nothing is served between them.
  `
  CREATE TABLE "mailbox_person" (
    "mailbox_id" TEXT NOT NULL,
    "person" TEXT NOT NULL,
    "added_at" TEXT NOT NULL,
    "added_by" TEXT NOT NULL,
    PRIMARY KEY ("mailbox_id", "person")
  );
  CREATE INDEX "mailbox_person_person_idx" ON "mailbox_person" ("person");

  INSERT INTO "mailbox_person" ("mailbox_id", "person", "added_at", "added_by")
  SELECT "id", lower(trim("connected_by")), "connected_at", 'migration 19'
    FROM "mailbox"
   WHERE "kind" = 'gmail' AND trim("connected_by") != '' AND "connected_by" NOT LIKE 'agent:%';
  `,

  // 20 ── what an email's calendar part says, kept on the message (so a conversation shows an invitation, an update, a cancellation or a guest's answer in place of an empty bubble).
  // `calendar` is the summary the inbox reads ONCE when the mail arrives (src/calendar-summary.ts, and the workspace's `CalendarSummary`) as JSON: what the part is, the first event's title, time, place, organizer and guests. NULL means the message
  // was not looked at (stored before this column, or its calendar bytes could not be fetched at arrival); the text `none` means it was looked at and has no summary, so the one-time pass (`Mailroom.summariseStoredCalendarMail`, a setting row says
  // done) never reads it again. Nothing else changes: the event key and its closing (migration 15) are untouched.
  //
  // ── ONE-WAY, AND THE SMALLEST IT CAN BE ─────────────────────────────────
  // One nullable column; no index, no backfill, no row rewritten. A build before this one refuses a store at version 21 (`migrate`, below), so never redeploy an older commit as it was: keep every migration in the list, undo by a build of the old
  // code that still carries this one (an undo build keeps migrations 12 to 20), and take a bookmark (scripts/inbox.ts bookmark) before applying. test/schema-calendar.test.ts runs it over a store with today's schema.
  `
  ALTER TABLE "message" ADD COLUMN "calendar" TEXT;
  `,

  // 21 ── the company's leads (the `leads` switch; the workspace's inbox-leads.ts): one request on a contact, in a stage of the install's. `contact_id` is the person (no foreign key: a merge moves a
  // contact's leads before it deletes the absorbed contact, `mergeContacts`, and its undo moves them back); `mailbox` is the ADDRESS of the mailbox the leads belonged to when the lead was made, which
  // decides who sees it (`canSee` over that mailbox's id); `stage` is a stage id and `fields` a JSON object by the install's field keys, both checked by the part against the install, never here;
  // `source` names the company's site a lead came from (NULL for one made by hand); `email` and `phone` are what it came with; `requests` counts the requests folded into it; `rev` goes up with every
  // change of its stage or its fields. `lead_request` is every request a site sent, by the site's own id for it, and the lead it went to: a send repeated (a retry after a lost answer) finds its row and
  // changes nothing, and a lead's requests are counted from it.
  //
  // ── ONE-WAY, AND THE SMALLEST IT CAN BE ─────────────────────────────────
  // Two tables and two indexes; no row of any other table is touched. A build before this one refuses a store at version 22 (`migrate`, below), so never redeploy an older commit as it was: keep every
  // migration in the list, undo by a build of the old code that still carries this one (an undo build keeps migrations 12 to 21), and take a bookmark (scripts/inbox.ts bookmark) before applying.
  // test/leads.test.ts runs it over a store with today's schema.
  `
  CREATE TABLE "lead" (
    "id" TEXT PRIMARY KEY,
    "contact_id" TEXT NOT NULL,
    "mailbox" TEXT NOT NULL,
    "stage" TEXT NOT NULL,
    "fields" TEXT NOT NULL DEFAULT '{}',
    "source" TEXT,
    "email" TEXT,
    "phone" TEXT,
    "requests" INTEGER NOT NULL DEFAULT 1,
    "created_at" TEXT NOT NULL,
    "created_by" TEXT NOT NULL,
    "last_request_at" TEXT NOT NULL,
    "stage_at" TEXT,
    "stage_by" TEXT,
    "rev" INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX "lead_contact_idx" ON "lead" ("contact_id");
  CREATE TABLE "lead_request" (
    "source" TEXT NOT NULL,
    "external_id" TEXT NOT NULL,
    "lead_id" TEXT NOT NULL,
    "at" TEXT NOT NULL,
    PRIMARY KEY ("source", "external_id")
  );
  CREATE INDEX "lead_request_lead_idx" ON "lead_request" ("lead_id");
  `,

  // 22 ── a fifth kind of mailbox, fed by the texts bridge (the owner's phone, paired as Messages for web is), and the three things a text conversation needs.
  //
  // ── ONE-WAY, AND THE FOURTH REBUILD OF `mailbox` ────────────────────────────────────────────────────────────────
  // SQLite cannot alter a CHECK, and `kind IN ('gmail', 'cloudflare', 'telegram', 'jmap')` must become `(..., 'texts')`; the `bridge_state` check must also take the two states a phone-paired bridge has that Telegram's does
  // not (`phone-not-answering`, `session-taken`). The table is made again exactly as migrations 8, 16 and 18 did it, for the reasons migration 8's comment gives (read them before touching this): `PRAGMA defer_foreign_keys = ON`, the
  // rows copied aside, the old table dropped, the new one created under its own name and the rows put back, so the checks at the commit find every reference settled. Five tables point at `mailbox` (`conversation`,
  // `message`, `arrival_owed`, `assist_owed`, `knowledge_entry`) and none has an ON DELETE action, so no child row is touched. Every column is copied by name and the table gains NO column: a Gmail, Cloudflare, Telegram or
  // JMAP row comes out of this exactly as it went in. A build before this one refuses a store at version 23 (`migrate`, below), so never redeploy an older commit as it was: keep every migration in the list, undo by a build of the
  // old code that still carries this one (an undo build keeps migrations 12 to 22), and take a bookmark (scripts/inbox.ts bookmark) before applying. test/schema-texts.test.ts runs it over a store holding all four other
  // kinds of row, with the checks enforced.
  //
  // ── WHAT A TEXTS MAILBOX USES OF THE ROW ──────────────────────────────────────────────────────────────────────────
  // One row for the owner's one phone, made by the bridge's first call: `address` is the bridge's own id for the paired phone, `display_name` is "Texts" (the pill). It has no position (the phone has no account-wide cursor; the
  // catch-up lists the phone's conversations against the newest message held per chat), no token and no labels. `last_push_at`, `checked_in_at` (written at most once a minute from the bridge's work requests, its heartbeat),
  // `bridge_state` and `bridge_state_at` mean what they mean for Telegram.
  //
  // ── WHAT A TEXT CONVERSATION ADDS ─────────────────────────────────────────────────────────────────────────────────
  // `conversation.text_chat_id` finds the conversation of a chat, unique per mailbox as a Gmail thread is: the bridge's own id for the chat. `conversation.text_kind` is what kind of chat it is (`person`, `short-code`,
  // `named-sender`, `business` or `group`; groups are carried later, and the column is here so that needs no second rebuild). A text message needs no column: its key is the chat's id and the phone's own id for it
  // on the existing arrival key, unique per mailbox; its edit and deletion stamps are migration 16's `edited_at` and `deleted_at`.
  `
  PRAGMA defer_foreign_keys = ON;

  CREATE TABLE "mailbox_copy" AS SELECT * FROM "mailbox";
  DROP TABLE "mailbox";

  CREATE TABLE "mailbox" (
    "id" TEXT PRIMARY KEY,
    "kind" TEXT NOT NULL CHECK ("kind" IN ('gmail', 'cloudflare', 'telegram', 'jmap', 'texts')),
    "address" TEXT NOT NULL,
    "refresh_token" TEXT,
    "scopes" TEXT NOT NULL DEFAULT '',
    "history_id" TEXT,
    "watch_expiry" TEXT,
    "connected_at" TEXT NOT NULL,
    "connected_by" TEXT NOT NULL,
    "last_push_at" TEXT,
    "last_sync_at" TEXT,
    "last_error" TEXT,
    "last_error_at" TEXT,
    "last_resync_at" TEXT,
    "retry_count" INTEGER NOT NULL DEFAULT 0,
    "push_seq" INTEGER NOT NULL DEFAULT 0,
    "synced_seq" INTEGER NOT NULL DEFAULT 0,
    "push_suspect_at" TEXT,
    "job" TEXT,
    "display_name" TEXT NOT NULL DEFAULT '',
    "last_arrival_at" TEXT,
    "assistant" INTEGER NOT NULL DEFAULT 0,
    "assistant_set_by" TEXT,
    "assistant_set_at" TEXT,
    "grant_lapsed_at" TEXT,
    "checked_in_at" TEXT,
    "bridge_state" TEXT CHECK ("bridge_state" IN ('live', 'catching-up', 'signed-out', 'phone-not-answering', 'session-taken')),
    "bridge_state_at" TEXT,
    UNIQUE ("kind", "address")
  );

  INSERT INTO "mailbox" ("id", "kind", "address", "refresh_token", "scopes", "history_id", "watch_expiry",
    "connected_at", "connected_by", "last_push_at", "last_sync_at", "last_error", "last_error_at", "last_resync_at",
    "retry_count", "push_seq", "synced_seq", "push_suspect_at", "job", "display_name", "last_arrival_at",
    "assistant", "assistant_set_by", "assistant_set_at", "grant_lapsed_at", "checked_in_at", "bridge_state", "bridge_state_at")
  SELECT "id", "kind", "address", "refresh_token", "scopes", "history_id", "watch_expiry",
    "connected_at", "connected_by", "last_push_at", "last_sync_at", "last_error", "last_error_at", "last_resync_at",
    "retry_count", "push_seq", "synced_seq", "push_suspect_at", "job", "display_name", "last_arrival_at",
    "assistant", "assistant_set_by", "assistant_set_at", "grant_lapsed_at", "checked_in_at", "bridge_state", "bridge_state_at"
  FROM "mailbox_copy";

  DROP TABLE "mailbox_copy";

  ALTER TABLE "conversation" ADD COLUMN "text_chat_id" TEXT;
  ALTER TABLE "conversation" ADD COLUMN "text_kind" TEXT;
  CREATE UNIQUE INDEX "conversation_text_idx" ON "conversation" ("mailbox_id", "text_chat_id")
    WHERE "text_chat_id" IS NOT NULL;
  `,

  // 23 ── the access hash of a person seen in a group, kept on their Telegram address.
  // `telegram_person.access_hash` is what Telegram addresses a person by when the owner has no chat with them (they share only a group): the bridge pushes it with the person's messages in a group, and the inbox hands it back in the
  // offer of the first message to them (`TelegramOwed` `open`), so a bridge that restarted since it saw them can still write. An identifier and no part of a message, but private to the owner: nothing selects it into a view, a
  // log or an audit row (`test/telegram-access-hash.test.ts` pins that). NULL for every person made before this column, and for one the bridge never described with a hash.
  //
  // ── ONE-WAY, AND THE SMALLEST IT CAN BE ─────────────────────────────────
  // One nullable column; no index, no backfill, no row rewritten. A build before this one refuses a store at version 24 (`migrate`, below), so never redeploy an older commit as it was: keep every migration in the list, undo by a build of
  // the old code that still carries this one (an undo build keeps migrations 12 to 23), and take a bookmark (scripts/inbox.ts bookmark) before applying. test/telegram-access-hash.test.ts runs it over a store with today's schema.
  `
  ALTER TABLE "telegram_person" ADD COLUMN "access_hash" TEXT;
  `,

  // 24 ── a kept summary of every conversation, the menu's totals kept beside it, and what each mailbox holds (ADR 0001 decision 46).
  //
  // ── WHAT IT ADDS ─────────────────────────────────────────────────────────
  // `conversation_summary`, a row per conversation holding what a list row, a list's filters and the menu need of it (src/store/summary.ts says which: the state its messages fold to, the message and the draft a row shows, who is
  // on it and where it is listed, whether Bulk), so a list reads a screen's rows and not every message of the store; `conversation_party`, the newest time each identity wrote on a conversation and was touched on it (the
  // placement's input); `menu_part`, `menu_ref` and `menu_total`, what each conversation adds to each count of the menu, how many conversations hold each person in each count, and the counts themselves, as the menu
  // counts them (rows, a person each); the counts of what each mailbox holds (messages, conversations, messages the spam check judged) and of contacts, in the same `menu_total`; `summary_dirty` and
  // `summary_people_dirty`, the conversations changed and not yet settled; `summary_meta`, what the kept placement was made under; and `summary_clock`. Nothing stored is changed or deleted.
  //
  // ── HOW IT STAYS EQUAL TO THE MESSAGES ───────────────────────────────────
  // Triggers write a conversation's id into `summary_dirty` in the very statement that inserts, deletes or changes a `message` or a `conversation` row (an update only when it names a column the summary reads: the two
  // lists in src/store/summary.ts, held equal to the columns below by test/summary.test.ts), and into `summary_people_dirty` in the statement that changes who is on a conversation or what is known of them (a participant, an
  // identity, a contact's name or Client, a Telegram person). `SummaryKeeper.settle` settles whatever is marked and every read of the summary settles first, so no write path, now or added later, can leave a summary
  // behind: it needs no call from the code that writes. The mailbox and contact counts are kept by triggers alone, in the statement that changes the row counted.
  //
  // ── FILLED ONCE, BY THE SAME PATH ────────────────────────────────────────
  // Every conversation is marked dirty here, and the object settles them when it starts under this migration (src/durable.ts), so the first request finds them settled; nothing is special-cased. The counts are filled from the tables here.
  //
  // ── NO INDEX ON `message` OR `conversation` ──────────────────────────────
  // The counts of what a mailbox holds are kept, so the grouped counts (and the indexes they needed) are gone; the daily pass compares the kept counts with the grouped ones.
  //
  // ── ONE-WAY, WITH A BOOKMARK ─────────────────────────────────────────────
  // A build before this one refuses a store at version 25 (`migrate`, below), so never redeploy an older commit as it was: keep every migration in the list, undo by a build of the new code that reads the old way
  // (`READS_THE_SUMMARY`, src/store/summary.ts), and take a bookmark (scripts/inbox.ts bookmark) before applying. The tables and triggers are derived: `SummaryKeeper.check` rebuilds them from the messages. A later migration
  // that makes `message`, `conversation`, `contact`, `identity`, `participant` or `telegram_person` again drops their triggers and renumbers rowids: it must create the triggers again and start the build again (`INSERT OR REPLACE INTO summary_meta` of `backfill`, as migration 24 does).
  `
  CREATE TABLE "conversation_summary" (
    "conversation_id" TEXT PRIMARY KEY,
    "seq" INTEGER NOT NULL,
    "mailbox_id" TEXT,
    "last_activity_at" TEXT NOT NULL,
    "chat_kind" TEXT,
    "text_kind" TEXT,
    "sort" TEXT,
    "sort_by" TEXT,
    "open" INTEGER NOT NULL,
    "unread" INTEGER NOT NULL,
    "read_by" TEXT,
    "read_at" TEXT,
    "closed_by" TEXT,
    "closed_at" TEXT,
    "drafts" INTEGER NOT NULL,
    "newest_id" TEXT,
    "draft_id" TEXT,
    "latest_direction" TEXT,
    "latest_at" TEXT,
    "latest_from" TEXT,
    "through" INTEGER NOT NULL,
    "needs_reply" INTEGER,
    "inbound_id" TEXT,
    "inbound_identity_id" TEXT,
    "inbound_at" TEXT,
    "inbound_labels" TEXT NOT NULL,
    "inbound_unsubscribe" INTEGER NOT NULL,
    "inbound_junk" REAL,
    "automated" INTEGER NOT NULL,
    "client_ids" TEXT NOT NULL,
    "bulk" INTEGER NOT NULL,
    "people" TEXT NOT NULL,
    "placed" TEXT NOT NULL,
    "changed_no" INTEGER NOT NULL
  );
  CREATE INDEX "summary_activity_idx" ON "conversation_summary" ("last_activity_at", "seq");
  CREATE INDEX "summary_open_idx" ON "conversation_summary" ("last_activity_at", "seq") WHERE "open" = 1;
  CREATE INDEX "summary_inbox_idx" ON "conversation_summary" ("last_activity_at", "seq") WHERE "open" = 1 AND "bulk" = 0;
  CREATE INDEX "summary_unread_idx" ON "conversation_summary" ("last_activity_at", "seq") WHERE "open" = 1 AND "bulk" = 0 AND "unread" = 1;
  CREATE INDEX "summary_mailbox_idx" ON "conversation_summary" ("mailbox_id", "last_activity_at", "seq");
  CREATE INDEX "summary_drafts_idx" ON "conversation_summary" ("last_activity_at", "seq") WHERE "drafts" > 0;

  CREATE TABLE "conversation_party" (
    "conversation_id" TEXT NOT NULL,
    "identity_id" TEXT NOT NULL,
    "wrote_at" TEXT,
    "touched_at" TEXT,
    PRIMARY KEY ("conversation_id", "identity_id")
  ) WITHOUT ROWID;

  CREATE TABLE "menu_part" (
    "conversation_id" TEXT NOT NULL,
    "dim" TEXT NOT NULL,
    "row_key" TEXT NOT NULL,
    "unread" INTEGER NOT NULL,
    PRIMARY KEY ("conversation_id", "dim", "row_key")
  ) WITHOUT ROWID;

  CREATE TABLE "menu_ref" (
    "row_key" TEXT NOT NULL,
    "dim" TEXT NOT NULL,
    "n" INTEGER NOT NULL,
    "u" INTEGER NOT NULL,
    PRIMARY KEY ("row_key", "dim")
  ) WITHOUT ROWID;

  CREATE TABLE "menu_total" (
    "dim" TEXT PRIMARY KEY,
    "rows" INTEGER NOT NULL,
    "unread_rows" INTEGER NOT NULL
  ) WITHOUT ROWID;

  CREATE TABLE "summary_dirty" (
    "conversation_id" TEXT PRIMARY KEY
  ) WITHOUT ROWID;

  CREATE TABLE "summary_people_dirty" (
    "conversation_id" TEXT PRIMARY KEY
  ) WITHOUT ROWID;

  CREATE TABLE "summary_meta" (
    "key" TEXT PRIMARY KEY,
    "value" TEXT NOT NULL
  ) WITHOUT ROWID;

  CREATE TABLE "summary_clock" (
    "id" TEXT PRIMARY KEY CHECK ("id" = 'n'),
    "n" INTEGER NOT NULL
  );
  INSERT INTO "summary_clock" ("id", "n") VALUES ('n', 0);

  CREATE TRIGGER "message_summary_insert" AFTER INSERT ON "message" WHEN NEW."conversation_id" IS NOT NULL
  BEGIN
    INSERT OR IGNORE INTO "summary_dirty" ("conversation_id") VALUES (NEW."conversation_id");
  END;

  CREATE TRIGGER "message_summary_delete" AFTER DELETE ON "message" WHEN OLD."conversation_id" IS NOT NULL
  BEGIN
    INSERT OR IGNORE INTO "summary_dirty" ("conversation_id") VALUES (OLD."conversation_id");
  END;

  CREATE TRIGGER "message_summary_update" AFTER UPDATE OF
    "conversation_id", "identity_id", "gmail_id", "jmap_id", "status", "direction", "labels", "list_unsubscribe", "clef_junk",
    "read_at", "read_by", "closed_at", "closed_by", "sent_at", "created_at", "from_header", "telegram_to_me", "deleted_at"
  ON "message"
  BEGIN
    INSERT OR IGNORE INTO "summary_dirty" ("conversation_id") SELECT NEW."conversation_id" WHERE NEW."conversation_id" IS NOT NULL;
    INSERT OR IGNORE INTO "summary_dirty" ("conversation_id") SELECT OLD."conversation_id" WHERE OLD."conversation_id" IS NOT NULL;
  END;

  CREATE TRIGGER "conversation_summary_insert" AFTER INSERT ON "conversation"
  BEGIN
    INSERT OR IGNORE INTO "summary_dirty" ("conversation_id") VALUES (NEW."id");
  END;

  CREATE TRIGGER "conversation_summary_delete" AFTER DELETE ON "conversation"
  BEGIN
    INSERT OR IGNORE INTO "summary_dirty" ("conversation_id") VALUES (OLD."id");
  END;

  CREATE TRIGGER "conversation_summary_update" AFTER UPDATE OF
    "mailbox_id", "last_activity_at", "sort", "sort_by", "telegram_kind", "text_kind"
  ON "conversation"
  BEGIN
    INSERT OR IGNORE INTO "summary_dirty" ("conversation_id") VALUES (NEW."id");
  END;

  CREATE TRIGGER "participant_summary_insert" AFTER INSERT ON "participant"
  BEGIN
    INSERT OR IGNORE INTO "summary_people_dirty" ("conversation_id") VALUES (NEW."conversation_id");
  END;

  CREATE TRIGGER "participant_summary_delete" AFTER DELETE ON "participant"
  BEGIN
    INSERT OR IGNORE INTO "summary_people_dirty" ("conversation_id") VALUES (OLD."conversation_id");
  END;

  CREATE TRIGGER "identity_summary_insert" AFTER INSERT ON "identity"
  BEGIN
    INSERT OR IGNORE INTO "summary_people_dirty" ("conversation_id")
      SELECT p."conversation_id" FROM "participant" p JOIN "identity" i ON i."id" = p."identity_id" WHERE i."contact_id" = NEW."contact_id"
      UNION SELECT m."conversation_id" FROM "message" m JOIN "identity" i ON i."id" = m."identity_id" WHERE i."contact_id" = NEW."contact_id" AND m."conversation_id" IS NOT NULL;
  END;

  CREATE TRIGGER "identity_summary_update" AFTER UPDATE OF "contact_id", "kind", "address" ON "identity"
  WHEN OLD."contact_id" IS NOT NEW."contact_id" OR OLD."kind" IS NOT NEW."kind" OR OLD."address" IS NOT NEW."address"
  BEGIN
    INSERT OR IGNORE INTO "summary_people_dirty" ("conversation_id")
      SELECT p."conversation_id" FROM "participant" p JOIN "identity" i ON i."id" = p."identity_id" WHERE i."contact_id" IN (NEW."contact_id", OLD."contact_id")
      UNION SELECT m."conversation_id" FROM "message" m JOIN "identity" i ON i."id" = m."identity_id" WHERE i."contact_id" IN (NEW."contact_id", OLD."contact_id") AND m."conversation_id" IS NOT NULL
      UNION SELECT m."conversation_id" FROM "message" m WHERE m."identity_id" = NEW."id" AND m."conversation_id" IS NOT NULL;
  END;

  CREATE TRIGGER "identity_summary_delete" AFTER DELETE ON "identity"
  BEGIN
    INSERT OR IGNORE INTO "summary_people_dirty" ("conversation_id")
      SELECT p."conversation_id" FROM "participant" p JOIN "identity" i ON i."id" = p."identity_id" WHERE i."contact_id" = OLD."contact_id"
      UNION SELECT m."conversation_id" FROM "message" m JOIN "identity" i ON i."id" = m."identity_id" WHERE i."contact_id" = OLD."contact_id" AND m."conversation_id" IS NOT NULL;
  END;

  CREATE TRIGGER "contact_summary_update" AFTER UPDATE OF "name", "client_id" ON "contact"
  WHEN OLD."name" IS NOT NEW."name" OR OLD."client_id" IS NOT NEW."client_id"
  BEGIN
    INSERT OR IGNORE INTO "summary_people_dirty" ("conversation_id")
      SELECT p."conversation_id" FROM "participant" p JOIN "identity" i ON i."id" = p."identity_id" WHERE i."contact_id" = NEW."id"
      UNION SELECT m."conversation_id" FROM "message" m JOIN "identity" i ON i."id" = m."identity_id" WHERE i."contact_id" = NEW."id" AND m."conversation_id" IS NOT NULL;
  END;

  CREATE TRIGGER "telegram_person_summary_insert" AFTER INSERT ON "telegram_person"
  BEGIN
    INSERT OR IGNORE INTO "summary_people_dirty" ("conversation_id")
      SELECT p."conversation_id" FROM "participant" p JOIN "identity" i ON i."id" = p."identity_id" WHERE i."contact_id" = (SELECT "contact_id" FROM "identity" WHERE "id" = NEW."identity_id")
      UNION SELECT m."conversation_id" FROM "message" m JOIN "identity" i ON i."id" = m."identity_id" WHERE i."contact_id" = (SELECT "contact_id" FROM "identity" WHERE "id" = NEW."identity_id") AND m."conversation_id" IS NOT NULL;
  END;

  CREATE TRIGGER "telegram_person_summary_update" AFTER UPDATE OF "bot", "chat" ON "telegram_person"
  WHEN OLD."bot" IS NOT NEW."bot" OR OLD."chat" IS NOT NEW."chat"
  BEGIN
    INSERT OR IGNORE INTO "summary_people_dirty" ("conversation_id")
      SELECT p."conversation_id" FROM "participant" p JOIN "identity" i ON i."id" = p."identity_id" WHERE i."contact_id" = (SELECT "contact_id" FROM "identity" WHERE "id" = NEW."identity_id")
      UNION SELECT m."conversation_id" FROM "message" m JOIN "identity" i ON i."id" = m."identity_id" WHERE i."contact_id" = (SELECT "contact_id" FROM "identity" WHERE "id" = NEW."identity_id") AND m."conversation_id" IS NOT NULL;
  END;

  CREATE TRIGGER "message_hold_insert" AFTER INSERT ON "message" WHEN NEW."mailbox_id" IS NOT NULL
  BEGIN
    INSERT INTO "menu_total" ("dim", "rows", "unread_rows") VALUES ('msgs:' || NEW."mailbox_id", 1, 0) ON CONFLICT ("dim") DO UPDATE SET "rows" = "rows" + 1;
    INSERT INTO "menu_total" ("dim", "rows", "unread_rows") SELECT 'judged:' || NEW."mailbox_id", 1, 0 WHERE NEW."clef_junk" IS NOT NULL ON CONFLICT ("dim") DO UPDATE SET "rows" = "rows" + 1;
  END;

  CREATE TRIGGER "message_hold_delete" AFTER DELETE ON "message" WHEN OLD."mailbox_id" IS NOT NULL
  BEGIN
    UPDATE "menu_total" SET "rows" = "rows" - 1 WHERE "dim" = 'msgs:' || OLD."mailbox_id";
    UPDATE "menu_total" SET "rows" = "rows" - 1 WHERE "dim" = 'judged:' || OLD."mailbox_id" AND OLD."clef_junk" IS NOT NULL;
  END;

  CREATE TRIGGER "message_hold_update" AFTER UPDATE OF "mailbox_id", "clef_junk" ON "message"
  WHEN OLD."mailbox_id" IS NOT NEW."mailbox_id" OR OLD."clef_junk" IS NOT NEW."clef_junk"
  BEGIN
    UPDATE "menu_total" SET "rows" = "rows" - 1 WHERE "dim" = 'msgs:' || OLD."mailbox_id" AND OLD."mailbox_id" IS NOT NULL;
    UPDATE "menu_total" SET "rows" = "rows" - 1 WHERE "dim" = 'judged:' || OLD."mailbox_id" AND OLD."mailbox_id" IS NOT NULL AND OLD."clef_junk" IS NOT NULL;
    INSERT INTO "menu_total" ("dim", "rows", "unread_rows") SELECT 'msgs:' || NEW."mailbox_id", 1, 0 WHERE NEW."mailbox_id" IS NOT NULL ON CONFLICT ("dim") DO UPDATE SET "rows" = "rows" + 1;
    INSERT INTO "menu_total" ("dim", "rows", "unread_rows") SELECT 'judged:' || NEW."mailbox_id", 1, 0 WHERE NEW."mailbox_id" IS NOT NULL AND NEW."clef_junk" IS NOT NULL ON CONFLICT ("dim") DO UPDATE SET "rows" = "rows" + 1;
  END;

  CREATE TRIGGER "conversation_hold_insert" AFTER INSERT ON "conversation" WHEN NEW."mailbox_id" IS NOT NULL
  BEGIN
    INSERT INTO "menu_total" ("dim", "rows", "unread_rows") VALUES ('convs:' || NEW."mailbox_id", 1, 0) ON CONFLICT ("dim") DO UPDATE SET "rows" = "rows" + 1;
  END;

  CREATE TRIGGER "conversation_hold_delete" AFTER DELETE ON "conversation" WHEN OLD."mailbox_id" IS NOT NULL
  BEGIN
    UPDATE "menu_total" SET "rows" = "rows" - 1 WHERE "dim" = 'convs:' || OLD."mailbox_id";
  END;

  CREATE TRIGGER "conversation_hold_update" AFTER UPDATE OF "mailbox_id" ON "conversation"
  WHEN OLD."mailbox_id" IS NOT NEW."mailbox_id"
  BEGIN
    UPDATE "menu_total" SET "rows" = "rows" - 1 WHERE "dim" = 'convs:' || OLD."mailbox_id" AND OLD."mailbox_id" IS NOT NULL;
    INSERT INTO "menu_total" ("dim", "rows", "unread_rows") SELECT 'convs:' || NEW."mailbox_id", 1, 0 WHERE NEW."mailbox_id" IS NOT NULL ON CONFLICT ("dim") DO UPDATE SET "rows" = "rows" + 1;
  END;

  CREATE TRIGGER "contact_count_insert" AFTER INSERT ON "contact"
  BEGIN
    INSERT INTO "menu_total" ("dim", "rows", "unread_rows") VALUES ('contacts', 1, 0) ON CONFLICT ("dim") DO UPDATE SET "rows" = "rows" + 1;
  END;

  CREATE TRIGGER "contact_count_delete" AFTER DELETE ON "contact"
  BEGIN
    UPDATE "menu_total" SET "rows" = "rows" - 1 WHERE "dim" = 'contacts';
  END;

  -- Nothing is read and nothing is made here, whatever the store's size: a store with anything in it is marked as to be built, and the object builds it in steps from its first start (\`SummaryKeeper.backfill\`: the
  -- counts of what each mailbox holds first, then the summary of every conversation, a bounded number at a time, answering the old way until it is done). The triggers above count from zero meanwhile; the build sets the counts absolute.
  INSERT INTO "summary_meta" ("key", "value")
    SELECT 'backfill', '{"level":"all","after":"","holds":false}'
    WHERE EXISTS (SELECT 1 FROM "conversation") OR EXISTS (SELECT 1 FROM "message") OR EXISTS (SELECT 1 FROM "contact");
  `,

  // 25 ── what changed since a number: the index on the summary's change number, and the state of each mailbox that can lapse (ADR 0001 decision 47).
  //
  // ── WHAT IT ADDS ─────────────────────────────────────────────────────────
  // `summary_changed_idx`, an index on `conversation_summary` by its change number and then its row number (migration 24 kept the number and left the index for the read that asks "which conversations changed since N", which this is for): the read
  // is a search of the index from N, so what it costs is the rows that changed and not the number of conversations. `mailbox_state`, one row for each Gmail account and each mailbox on the install's own mail server (the two
  // kinds that can lapse or be disconnected) with its state word (`disconnected`: a Gmail account whose key is gone; `lapsed`: the grant is refused; `connected`: otherwise) and the number of the change that last altered it,
  // taken from the same clock (`summary_clock`) as the conversations', so one number says where a watcher stands in both.
  //
  // ── HOW IT STAYS RIGHT ───────────────────────────────────────────────────
  // Three triggers on `mailbox` write the row in the very statement that inserts a mailbox or changes the two columns its state is made of (`refresh_token`, `grant_lapsed_at`), and only when the state word differs from the
  // stored one, so a sync's stamp, a push's counter and a cursor that move all day write nothing here. Nothing that writes a mailbox has to remember: the state word is a function of the row and the triggers are the only writer.
  // Filled once, here, at number 0 (the state of the day the migration ran is not a change to anyone watching, who starts from the number it read).
  //
  // ── ONE-WAY, WITH A BOOKMARK ─────────────────────────────────────────────
  // A build before this one refuses a store at version 26 (`migrate`, below), so never redeploy an older commit as it was; undo by a build of the new code that no longer asks, and take a bookmark (scripts/inbox.ts bookmark)
  // before applying. Both additions are derived: dropping them loses nothing a message or a mailbox holds.
  `
  CREATE INDEX "summary_changed_idx" ON "conversation_summary" ("changed_no", "seq");

  CREATE TABLE "mailbox_state" (
    "mailbox_id" TEXT PRIMARY KEY,
    "state" TEXT NOT NULL,
    "changed_no" INTEGER NOT NULL
  );
  CREATE INDEX "mailbox_state_changed_idx" ON "mailbox_state" ("changed_no");

  INSERT INTO "mailbox_state" ("mailbox_id", "state", "changed_no")
    SELECT "id",
           CASE WHEN "kind" = 'gmail' AND "refresh_token" IS NULL THEN 'disconnected' WHEN "grant_lapsed_at" IS NOT NULL THEN 'lapsed' ELSE 'connected' END,
           0
      FROM "mailbox" WHERE "kind" IN ('gmail', 'jmap');

  CREATE TRIGGER "mailbox_state_insert" AFTER INSERT ON "mailbox" WHEN NEW."kind" IN ('gmail', 'jmap')
  BEGIN
    UPDATE "summary_clock" SET "n" = "n" + 1 WHERE "id" = 'n';
    INSERT OR REPLACE INTO "mailbox_state" ("mailbox_id", "state", "changed_no")
      SELECT NEW."id",
             CASE WHEN NEW."kind" = 'gmail' AND NEW."refresh_token" IS NULL THEN 'disconnected' WHEN NEW."grant_lapsed_at" IS NOT NULL THEN 'lapsed' ELSE 'connected' END,
             "n" FROM "summary_clock" WHERE "id" = 'n';
  END;

  CREATE TRIGGER "mailbox_state_update" AFTER UPDATE OF "kind", "refresh_token", "grant_lapsed_at" ON "mailbox"
  WHEN NEW."kind" IN ('gmail', 'jmap')
   AND (SELECT "state" FROM "mailbox_state" WHERE "mailbox_id" = NEW."id") IS NOT
       CASE WHEN NEW."kind" = 'gmail' AND NEW."refresh_token" IS NULL THEN 'disconnected' WHEN NEW."grant_lapsed_at" IS NOT NULL THEN 'lapsed' ELSE 'connected' END
  BEGIN
    UPDATE "summary_clock" SET "n" = "n" + 1 WHERE "id" = 'n';
    INSERT OR REPLACE INTO "mailbox_state" ("mailbox_id", "state", "changed_no")
      SELECT NEW."id",
             CASE WHEN NEW."kind" = 'gmail' AND NEW."refresh_token" IS NULL THEN 'disconnected' WHEN NEW."grant_lapsed_at" IS NOT NULL THEN 'lapsed' ELSE 'connected' END,
             "n" FROM "summary_clock" WHERE "id" = 'n';
  END;

  CREATE TRIGGER "mailbox_state_delete" AFTER DELETE ON "mailbox"
  BEGIN
    DELETE FROM "mailbox_state" WHERE "mailbox_id" = OLD."id";
  END;
  `,

  // 26 ── the chats that keep their own position, found by an index and not by reading every chat (ADR 0001 decision 49).
  //
  // ── WHAT IT ADDS ─────────────────────────────────────────────────────────
  // `conversation_telegram_pts_idx`, a partial index on the conversations that hold a position of their own (`telegram_pts`: a supergroup or a channel, a few of a store's chats): their mailbox, chat id and position. The Telegram bridge's
  // work request answers every such position, every minute it is asked (an older bridge needs them in every answer, so the question cannot be left out), and without this index the answer read every conversation of the mailbox
  // through its mailbox and left out those with no position afterwards. With it the read is the chats that have one and covers them: what it costs is the answer's own size, whatever the store holds.
  //
  // ── HOW IT STAYS RIGHT ───────────────────────────────────────────────────
  // An index holds what the table holds, in the same statement that writes it, so nothing has to remember to keep it. Filled by the statement below from the rows there are.
  //
  // ── ONE-WAY, WITH A BOOKMARK ─────────────────────────────────────────────
  // A build before this one refuses a store at version 27 (`migrate`, below), so never redeploy an older commit as it was; undo by a build of the new code that no longer asks. The index is derived: dropping it loses nothing a row holds.
  `
  CREATE INDEX IF NOT EXISTS "conversation_telegram_pts_idx" ON "conversation" ("mailbox_id", "telegram_chat_id", "telegram_pts")
    WHERE "telegram_pts" IS NOT NULL;
  `,

  // 27 ── a text index for search (ADR 0001 decision 50).
  //
  // ── WHAT IT ADDS ─────────────────────────────────────────────────────────
  // Two FTS5 tables with the trigram tokenizer, contentless (the text is not kept a second time) and without positions (`detail = none`): `message_search`, a row for each message under the message's rowid (its subject and
  // its text), and `person_search`, a row for each identity under the identity's rowid (the name of its contact and its address); and a view of how many rows each trigram is in for each (`message_search_vocab`,
  // `person_search_vocab`: FTS5's own read of its index, which says how common a word is for a few rows, so that a common one is left to the scan, `SearchIndex.estimate`). Search (`LeadStore.searchConversations`) used to ask `LIKE` of every message and every person of
  // every conversation, about twenty-four thousand rows a call on a store of two thousand conversations; it now asks the index which rows hold the pieces of a word and asks the same `LIKE` of those alone (src/store/search-index.ts says why that gives the
  // same answer). Nothing stored is changed or deleted.
  //
  // ── HOW IT STAYS RIGHT ───────────────────────────────────────────────────
  // Triggers write a row in the very statement that inserts a message or an identity, change a message's subject or text, change an identity's contact or address or a contact's name, and remove it in the statement that deletes it:
  // no write path has to remember. `INSERT OR REPLACE` throughout, so a row indexed twice is indexed once. A row left behind by a statement that replaces a row without firing its delete trigger is harmless (a candidate is looked up
  // in its table and confirmed by `LIKE`); a row MISSING is the only fault, and only a write that bypasses a trigger or a later migration that renumbers rowids can cause one (an unfinished build cannot: every search is the scan until it ends).
  //
  // ── BUILT IN STEPS ───────────────────────────────────────────────────────
  // Nothing is read or indexed here beyond what the triggers do from now on: a store with anything in it is marked as to be built (`summary_meta` `search_build`) and the object builds it in steps from its first start
  // (`SearchIndex.step`), answering every search the old way until it is done.
  //
  // ── A LATER MIGRATION THAT REMAKES `message`, `identity` OR `contact` ────────
  // renumbers rowids, which this index is keyed by: it must create these triggers again, empty both tables (`INSERT INTO "message_search" ("message_search") VALUES ('delete-all')`, and the same for `person_search`) and start the build
  // again (write the `search_build` row in `summary_meta`, as this migration does). A test asserts every trigger exists at the head version.
  //
  // ── ONE-WAY, WITH A BOOKMARK ─────────────────────────────────────────────
  // A build before this one refuses a store at version 28 (`migrate`, below), so never redeploy an older commit as it was; undo by a build of the new code with `READS_THE_SEARCH_INDEX` false, and take a bookmark
  // (scripts/inbox.ts bookmark) before applying. Both tables are derived: dropping them and their triggers loses nothing a message or a contact holds.
  `
  CREATE VIRTUAL TABLE "message_search" USING fts5("subject", "body", content = '', contentless_delete = 1, detail = none, tokenize = 'trigram');
  CREATE VIRTUAL TABLE "person_search" USING fts5("name", "address", content = '', contentless_delete = 1, detail = none, tokenize = 'trigram');
  CREATE VIRTUAL TABLE "message_search_vocab" USING fts5vocab("message_search", 'row');
  CREATE VIRTUAL TABLE "person_search_vocab" USING fts5vocab("person_search", 'row');

  CREATE TRIGGER "message_search_insert" AFTER INSERT ON "message"
  BEGIN
    INSERT OR REPLACE INTO "message_search" ("rowid", "subject", "body") VALUES (NEW."rowid", NEW."subject", NEW."body");
  END;

  CREATE TRIGGER "message_search_update" AFTER UPDATE OF "subject", "body" ON "message"
  WHEN NEW."subject" IS NOT OLD."subject" OR NEW."body" IS NOT OLD."body"
  BEGIN
    INSERT OR REPLACE INTO "message_search" ("rowid", "subject", "body") VALUES (NEW."rowid", NEW."subject", NEW."body");
  END;

  CREATE TRIGGER "message_search_delete" AFTER DELETE ON "message"
  BEGIN
    DELETE FROM "message_search" WHERE "rowid" = OLD."rowid";
  END;

  CREATE TRIGGER "identity_search_insert" AFTER INSERT ON "identity"
  BEGIN
    INSERT OR REPLACE INTO "person_search" ("rowid", "name", "address")
      SELECT NEW."rowid", "name", NEW."address" FROM "contact" WHERE "id" = NEW."contact_id";
  END;

  CREATE TRIGGER "identity_search_update" AFTER UPDATE OF "contact_id", "address" ON "identity"
  WHEN NEW."contact_id" IS NOT OLD."contact_id" OR NEW."address" IS NOT OLD."address"
  BEGIN
    INSERT OR REPLACE INTO "person_search" ("rowid", "name", "address")
      SELECT NEW."rowid", "name", NEW."address" FROM "contact" WHERE "id" = NEW."contact_id";
  END;

  CREATE TRIGGER "identity_search_delete" AFTER DELETE ON "identity"
  BEGIN
    DELETE FROM "person_search" WHERE "rowid" = OLD."rowid";
  END;

  CREATE TRIGGER "contact_search_insert" AFTER INSERT ON "contact"
  BEGIN
    INSERT OR REPLACE INTO "person_search" ("rowid", "name", "address")
      SELECT "rowid", NEW."name", "address" FROM "identity" WHERE "contact_id" = NEW."id";
  END;

  CREATE TRIGGER "contact_search_name" AFTER UPDATE OF "name" ON "contact" WHEN NEW."name" IS NOT OLD."name"
  BEGIN
    INSERT OR REPLACE INTO "person_search" ("rowid", "name", "address")
      SELECT "rowid", NEW."name", "address" FROM "identity" WHERE "contact_id" = NEW."id";
  END;

  INSERT INTO "summary_meta" ("key", "value")
    SELECT 'search_build', '{"messages":0,"people":0}'
    WHERE EXISTS (SELECT 1 FROM "message") OR EXISTS (SELECT 1 FROM "identity");
  `,
  // 28 (space 0.4.14; ADR 0001 decision 51): THE OPEN-LEADS COUNT KEPT, AND THE ADDRESS DOMAIN INDEXED.
  //
  // `lead_count` is how many leads there are in each (mailbox address, stage): the menu's count of open leads sums the rows whose stage is not a settled one and whose mailbox the person may see, so it reads the few rows of the
  // groups and not every lead. Three triggers on `lead` (insert, a change of stage or mailbox, delete) keep it equal to the grouped count of the table, in the statement that changes the lead, so no write path has to remember it;
  // a test holds it equal after every write path that touches a lead. The migration fills it from the leads there are now (the table is the site's requests, small by nature, and read once here).
  // `identity_domain_idx` is the address's domain (the part after its last "@", lower case: `domainOf`, src/clients.ts) over the email addresses, so the Client suggestions read the contacts that write from a Client's domain and
  // not every contact. The expression is held equal to `DOMAIN_OF_ADDRESS` (src/store/schema.ts) by a test, and the read that uses it names the same text.
  //
  // ── ONE-WAY, AND THE SMALLEST IT CAN BE ─────────────────────────────────
  // One table, three triggers and one index; no row of any other table is touched, and a store with no leads fills nothing. Keep the migration in the list; undo by a build of the old code that still carries it, and take a
  // bookmark (scripts/inbox.ts bookmark) before applying. The index is built once, reading the identities there are.
  `
  CREATE TABLE "lead_count" (
    "mailbox" TEXT NOT NULL,
    "stage" TEXT NOT NULL,
    "n" INTEGER NOT NULL,
    PRIMARY KEY ("mailbox", "stage")
  ) WITHOUT ROWID;
  INSERT INTO "lead_count" ("mailbox", "stage", "n")
    SELECT "mailbox", "stage", count(*) FROM "lead" GROUP BY "mailbox", "stage";

  CREATE TRIGGER "lead_count_insert" AFTER INSERT ON "lead"
  BEGIN
    INSERT INTO "lead_count" ("mailbox", "stage", "n") VALUES (NEW."mailbox", NEW."stage", 1)
      ON CONFLICT ("mailbox", "stage") DO UPDATE SET "n" = "n" + 1;
  END;

  CREATE TRIGGER "lead_count_update" AFTER UPDATE OF "stage", "mailbox" ON "lead"
  WHEN NEW."stage" IS NOT OLD."stage" OR NEW."mailbox" IS NOT OLD."mailbox"
  BEGIN
    UPDATE "lead_count" SET "n" = "n" - 1 WHERE "mailbox" = OLD."mailbox" AND "stage" = OLD."stage";
    DELETE FROM "lead_count" WHERE "mailbox" = OLD."mailbox" AND "stage" = OLD."stage" AND "n" <= 0;
    INSERT INTO "lead_count" ("mailbox", "stage", "n") VALUES (NEW."mailbox", NEW."stage", 1)
      ON CONFLICT ("mailbox", "stage") DO UPDATE SET "n" = "n" + 1;
  END;

  CREATE TRIGGER "lead_count_delete" AFTER DELETE ON "lead"
  BEGIN
    UPDATE "lead_count" SET "n" = "n" - 1 WHERE "mailbox" = OLD."mailbox" AND "stage" = OLD."stage";
    DELETE FROM "lead_count" WHERE "mailbox" = OLD."mailbox" AND "stage" = OLD."stage" AND "n" <= 0;
  END;

  CREATE INDEX "identity_domain_idx" ON "identity" (lower(substr("address", length(rtrim("address", replace("address", '@', ''))) + 1))) WHERE "kind" = 'email';
  `,
]

/**
 * The SQL for the domain of an email address as `identity_domain_idx` (migration 28) holds it: what follows the last "@", lower case (the whole address when there is none, which no domain equals). A read by domain names
 * exactly this text, which is how SQLite finds the index. `address` is the column's name (qualify it with the alias when a table is aliased).
 */
export const DOMAIN_OF_ADDRESS = (column = '"address"'): string =>
  `lower(substr(${column}, length(rtrim(${column}, replace(${column}, '@', ''))) + 1))`

/** The version a fully migrated inbox reports. */
export const INBOX_VERSION = INBOX_MIGRATIONS.length

/**
 * Enough of Cloudflare's `SqlStorage` for the store. Declared rather than
 * imported so nothing here depends on the Workers types being in scope. A SUBSET
 * on purpose: widening it is a decision, not an accident.
 */
export type InboxSql = {
  exec: (query: string, ...bindings: unknown[]) => SqlCursor
}

export type SqlCursor = {
  toArray: () => Record<string, unknown>[]
  one: () => Record<string, unknown>
  readonly rowsWritten: number
  /** The rows the statement has read so far (Cloudflare's cursor has it; the test SQL does not): final once the cursor has been read through. */
  readonly rowsRead?: number
}

/**
 * Bring storage up to date, and answer with the version it is now at.
 *
 * Idempotent and cheap on the common path: an object that is up to date reads
 * one row and writes nothing. It runs on EVERY construction of the object, which
 * is every time it is woken from hibernation, so it has to be.
 *
 * It throws on a version from the future. A store migrated by a NEWER deploy and
 * then read by an older one is a rollback, and there is nothing honest this
 * function could do about it: it cannot un-apply a migration, and pretending the
 * schema is what this build expects is how a read silently returns the wrong
 * columns. It shuts the inbox loudly rather than answering it wrongly.
 */
export function migrate(sql: InboxSql): number {
  sql.exec(`CREATE TABLE IF NOT EXISTS "inbox_meta" (
    "id" TEXT PRIMARY KEY CHECK ("id" = 'version'),
    "applied" INTEGER NOT NULL
  )`)

  const row = sql.exec(`SELECT applied FROM inbox_meta WHERE id = 'version'`).toArray()[0]
  const applied = row ? Number(row.applied) : 0

  if (applied > INBOX_MIGRATIONS.length) {
    throw new Error(
      `Inbox storage is at version ${applied}, but this build only knows ${INBOX_MIGRATIONS.length}. ` +
        'This is an older deploy reading a store a newer one migrated; deploy forwards rather than back.',
    )
  }

  for (let version = applied; version < INBOX_MIGRATIONS.length; version += 1) {
    sql.exec(INBOX_MIGRATIONS[version] as string)
  }

  if (applied !== INBOX_MIGRATIONS.length) {
    sql.exec(
      `INSERT INTO inbox_meta (id, applied) VALUES ('version', ?1)
         ON CONFLICT(id) DO UPDATE SET applied = excluded.applied`,
      INBOX_MIGRATIONS.length,
    )
  }

  return INBOX_MIGRATIONS.length
}
