# Installing the space for a company

From nothing to a company's own space at its own address. The space runs as one Cloudflare Worker in the company's own Cloudflare account, deployed from the company's own repository with [zbc](https://github.com/Zabaca/zbc). Nothing is hosted for you, and nothing of your install is ever in this folder.

The starting files give the smallest install: Today, Meet's chat and channels, Forms and signed documents, People, Clients and Knowledge, for the people you list, behind one sign-in. Mail, calls, the phone line, a calendar and the assistant are switched on afterwards, each by what the declaration says ("Turning a part on" below).

## What you need first

- A Cloudflare account on the Workers Paid plan, with the company's domain as a zone in it. The space takes one hostname of that zone (`space.` by default).
- A Zero Trust organisation in that account (the free plan is enough) with the one-time PIN sign-in offered. People sign in to the space through it; guests of a channel, signers of a document and the visitors of a booking link do not sign in.
- A repository with zbc in it (`bunx @zabaca/zbc init`), `sops` and an age key for its secrets, and `bun`.
- Sending from the company's domain turned on in Cloudflare (Email Sending), for the addresses Forms and Meet send from.

## 1. Pull the space

```sh
bunx @zabaca/zbc add space --env production
```

On a clean git tree this pulls the space into `vendor/space/` as one squashed commit, adds its folders to the root workspace, installs the zbc modules its deploy uses, and writes, only where absent:

| File | What it is |
|---|---|
| `packages/infra/environments/production/workspace.json` | The declaration: the company, its people, its businesses, what is switched on |
| `packages/infra/environments/production/workspace-install.json` | The install file: the account, and what each thing is called in it |
| `packages/infra/environments/production/workspace-content.json` | The assistants' personas and spam questions; empty to start |
| `packages/infra/space/modules.ts`, `packages/infra/space/production.ts` | The glue: your zbc modules handed to the space's kit, and the install it makes |
| `packages/infra/environments/production/*.ts` | One line per instance zbc applies: Forms' bucket and database, four Access applications, the Worker |

Read what it left in the working tree and commit it. `.zbc-vendor.json` records which version you pulled.

## 2. Say who the company is

Edit `workspace.json`. Every `yourcompany` and `.example` value is a placeholder:

- `company`: an id (lower case, no spaces; it is never shown), the name people see, the legal name documents carry, the domain and the time zone.
- `access.teamDomain`: your Zero Trust organisation's team domain.
- `space.host`: the address the space is served at.
- `senders`: the addresses Forms and Meet send from, on a domain with sending turned on.
- `formsService`: the name signers see, who they write to with a question, and the mailing line under a request.
- `people`: everyone who signs in, each with the address they sign in as and `owner` or `member`. The first owner is the one the space names wherever it names one person.
- `businesses`: at least one, the company itself.

Then `workspace-install.json`: the Cloudflare account id, and a name of your own for the Worker, the bucket and the database. **Choose these names once.** The Worker's name and its stores' names are what your records are kept under; renaming one later starts an empty one. The `access` names are the titles of the applications in Zero Trust, and the `secrets` names are the keys of your secrets file.

## 3. Make the secrets

In `packages/infra/environments/production/secrets.yaml` (sops), never in plain text:

- `CLOUDFLARE_API_TOKEN`, a token of the company's account that can do what the apply does. **Account:** Workers Scripts, D1, Workers R2 Storage, Queues, Access: Apps and Policies, and Access: Service Tokens, each Read and Write; Access: Organizations Read; Access: Identity Providers Read. **The company's zone:** Zone Read, Workers Routes Read and Write. It needs no DNS, billing or member permission.
- Forms' keys, made once and never replaced, by a script that writes them straight into the file:

  ```sh
  SPACE_DECLARATION=$PWD/packages/infra/environments/production/workspace.json \
    bun vendor/space/packages/forms/scripts/seal-certs.ts --production
  ```

  It makes the key every signed record is stored under and the company's own seal certificate, named for the company in the declaration. Keep the secrets file backed up: a lost data key is every record lost.
- The notifications key:

  ```sh
  SPACE_DECLARATION=$PWD/packages/infra/environments/production/workspace.json \
    bun vendor/space/packages/inbox/scripts/vapid-key.ts production
  ```
- The credential key, made once and never replaced (below, "The credential key"):

  ```sh
  SPACE_DECLARATION=$PWD/packages/infra/environments/production/workspace.json \
    bun vendor/space/packages/workspace/scripts/credential-key.ts production
  ```

  and its name in the install file, under `secrets`: `"credentials": { "key": "SPACE_CREDENTIAL_KEY" }`.

## 4. Look before applying

```sh
bun install
bunx @zabaca/zbc list production
```

Seven instances, the Worker last, each importing what must exist before it. A declaration and an install file that disagree stop here, with every problem named.

## 5. Apply, and look at it

```sh
bunx @zabaca/zbc apply production space
```

The apply makes the four Access applications, the bucket and the database (and runs its migrations), builds the Worker for your declaration, deploys it on your host and pushes its secrets. The first apply is the first thing made in the account, so read its output. Then check the address as `vendor/space/packages/space/README.md` says ("Checking an address after an apply"): no path answers without the sign-in, and signed in as an owner the tabs are the ones your declaration gives.

**A machine's door** (Claude's script, a bridge, the Clients and leads doors) is an Access application that admits one service token. Its entry in the install file names three things: `application`, `token`, and `secret`, the name the token's secret is held under in the environment's sops file. Cloudflare shows a token's secret once, so the token is made by the door instance's action, which stores it under that name without printing it: `bunx @zabaca/zbc run <env> <the door's instance> mint`, then commit the secrets file. An apply finds the token and stops, saying to mint, when it is absent. If the secret is lost, `bunx @zabaca/zbc run <env> <the door's instance> rotate --yes` makes a new one and the old stops working at once. Where the machine's secrets are another environment's (a bridge that runs on a host of its own), the entry says `"secretHeldElsewhere": true` in place of `secret`: the door admits the token by name, and the token is made and rotated where its secret is kept. Where the secret is kept by another environment of the same project, the entry keeps `secret` and adds `"secretEnvironment": "<that environment's name>"`: the door's `mint` and `rotate` then store it in that environment's secrets file, and `secretHeldElsewhere` is left for a token another repository owns.

The space is applied by hand, by a person who then looks at it; it is not a step of CI. A change to the declaration (a person added or removed) reaches the space only when it is applied.

## Turning a part on

Each part is a change to the declaration and, where it needs a store or a secret, to the install file, then an apply. `zbc list` shows the instances the change adds, and each new instance needs its one-line file beside the others (copy one and change the key). The invented company in `vendor/space/packages/workspace/northfield/` has every part on, and its three files are the worked example.

| Part | What it needs |
|---|---|
| A business mailbox | The mailbox in the declaration, a raw-mail bucket and a delivery-report queue in the install file (instances `inbox-raw` and `inbox-delivery`), and a routing rule in your zone that sends the address to the Worker by its name, added after the apply |
| Calls | A Cloudflare Realtime app and a TURN key, their ids in the install file and their secrets in the secrets file (instance `space-guest-calls`) |
| Gmail and Google calendars | A Google app of the company's own; `vendor/space/packages/inbox/docs/runbooks/inbox-google-setup.md` and `vendor/space/packages/calendar/docs/runbooks/calendar-google-setup.md` |
| Booking links (with Gmail) | One more open path: the install file's `access.guests.booking` (the names of the Access application and its policy for `/book/*`) and an instance file for `space-guest-booking` (copy `space-guest-signing`'s and change the key); the hand test is in the calendar runbook |
| The assistant | A persona per mailbox in the content file, and a model key in the secrets file |
| The phone line | `vendor/space/packages/meet/README.md` |

## Watching what the Worker does: traces

The Worker's logs are always on. Traces are an option of the install file, off until it says so, and an apply that turns them on changes nothing but that one setting of the Worker:

```json
"tracing": { "enabled": true, "samplingRate": 1 }
```

`samplingRate` is the share of requests traced, above 0 and at most 1, and is 1 where left out. With no `tracing` at all the Worker's settings say nothing about traces. To turn them off again, say `"enabled": false` and apply, and do not just delete the key: whether Cloudflare turns traces off for a Worker whose settings no longer mention them is not documented. Cloudflare keeps the traces in the install's own account for seven days and nothing leaves it. A trace is one request, with a span for each call to a Durable Object and for each SQL statement the objects run, and a statement's span says how many rows it read and wrote, which is where the objects' cost is found. Read them in the account's dashboard, under the Worker's Observability.

**What traces keep.** The logs keep each request's path and query already; traces keep more. The spans' attributes are Cloudflare's, and its documentation names no way to leave one out. Weigh this before turning traces on:

- **A statement's span keeps its SQL text and how many rows it read and wrote.** The text holds what the code wrote into the statement and never a value: a search's words, an address, a message's text and every credential are values the statement is given, not text in it, and the tests fail a statement whose text holds a credential.
- **Cloudflare's documentation lists a statement's bindings, the values it was given, among a span's attributes. What was measured is narrower, and it is the only thing here that was.** On workerd 1.20260714.1 (the runtime Cloudflare's Workers run on, run locally), a statement's span carries `db.query.text`, `cloudflare.durable_object.query.bindings` (the NUMBER of bindings, as text: `2`) and the rows read and written. Four controls went through a real Durable Object with a streaming tail worker reading every span event: a literal written into a statement's text WAS in the span; a value bound to a statement was NOT; a row read back by a statement was NOT; and a credential of the store's, bound and read back in plaintext on purpose, was NOT. **What was not measured is Cloudflare's own tracing service**, which may record more than workerd does, so the store acts as though bound values were kept.
- **No credential passes through a statement as plain text.** A credential is sealed before it reaches a statement and opened after it is read (`SPACE_CREDENTIAL_KEY`, below), so whatever a statement binds or returns is sealed text, useless without a key that is in no statement and no database:
  - **A Gmail account's refresh token.** Sealed before it is first written, in the row it belongs to; opened in memory for each use.
  - **A browser's notification keys** (the two keys that encrypt a notification to it). Sealed when the browser is added.
  - **The calendar's push channel secret.** Kept as a SHA-256 of itself (it only has to be recognised when Google sends it back, and it is 192 random bits), so no statement holds it. Google is given the secret itself, in the request that makes the channel.
  - **A guest's emailed six-digit code**, where the Worker holds the credential key: kept as a keyed hash (HMAC-SHA256), which cannot be worked back to the code by trying a million without the key. Without the key it is the SHA-256 of the address and the code it always was, good for ten minutes.
  - A session or a ticket is a SHA-256 of a long random value, which cannot be worked back.
- **What is NOT sealed, and still in a trace if a span keeps it:**
  - **A request's address.** A request's span carries its full address, so these are kept as they arrive: a signer's link, a booking's own link, a live connection's one-minute ticket, the mail server's push address with its token (an install with a mailbox on its own mail server: the server calls that address, a push subscription has only an address to give, so the token has to be in it and a span of every push keeps it, whatever a statement does with it; it only authenticates a hint that makes the space read the mailbox, and a server that has been told another address makes it worth nothing), and Google's one-use code on the return from connecting Gmail. The spans of the Worker's own outbound calls carry their addresses too (a Gmail search's words, calendar ids, which are usually addresses), and an incoming email's span carries its sender and recipient.
  - **A call's relay credentials** (Cloudflare's TURN username and password for each member of a call), kept in the call's own database and bound to a statement as they are given. They are made for eight hours and are worth nothing after.
  - **A call's name**, which is the secret in a guest's link to the call, and **a phone call's nonce** (64 random bits that Telnyx echoes back to show a webhook is ours, good for that call only), are values bound to statements.
  - **A search's words, an address, a message's text**: the content of the store, which a span would keep if it kept bindings.

**The credential key.** `SPACE_CREDENTIAL_KEY` is a Worker secret, 32 random bytes in base64, made once by `bun vendor/space/packages/workspace/scripts/credential-key.ts production` (it writes the key into the secrets file through `sops set --value-stdin`, so it is never printed) and pushed by the apply once the install file names it under `secrets.credentials.key`. Its rules:

- **It is never replaced.** A value sealed under one key does not open under another: the script has no replace, and refuses when the file holds a key. Losing it, or replacing it by hand, loses every sealed credential: each Gmail account must be connected again (one click each) and each browser must turn notifications on again. Nothing else is lost. Back the secrets file up as you do the forms' key.
- **Without it the stores still start and everything that was working keeps working**: a credential kept before this version is read as it always was. What refuses is only what would have to keep a new credential: connecting or reconnecting a Gmail account, and turning notifications on in a browser, each answers that the Worker has no credential key and that nothing was changed, and the log says it once at start. A guest's code is hashed as it always was.
- **A key that is set but is not 32 bytes in base64 is the same as none**, and the log says so at start.
- **What is already kept in plaintext is sealed without being bound again.** The daily pass seals a Gmail token the store holds as plaintext (one write, binding only the sealed text), and the first use of a token seals it too; a browser's keys are sealed on its next delivery and by the daily pass; a calendar channel's secret is kept as its hash the first time Google calls with it. Nothing is dropped, nothing is migrated at start, and a value that has not been sealed yet is read as it was. Reading it is a result row, which the measurement above did not find in a span.
- **The way back.** The store's schema is unchanged: sealed values are text in the columns that held plaintext, and the version of the store is the same. An older build of the code reads a sealed Gmail token as a token Google refuses (the account shows as lapsed and is connected again), a sealed browser key as one that cannot encrypt (its notifications fail until it is turned on again) and a hashed calendar channel secret as one that matches nothing (a notification is not accepted; the safety read every six hours still reads the calendar, and a channel is renewed within six days with a secret the older build keeps as it did). Nothing stops that build from starting, and the same key opens the sealed values again when this version is put back. That is read from the code; an older build was not run against sealed rows. The sealing itself is the one step that cannot be undone by the code: a token that was sealed is only as recoverable as the key, which is why the key is kept and never replaced.

So: with the key in place, **connecting Gmail accounts with traces on is no longer the thing to avoid**, and a connected account's token was sealed by the first daily pass after the apply. A token that was connected while traces were on, before this version, was bound in plaintext once: where a span keeps bindings, revoke the Worker's access to that Google account and connect it again, and the token that was kept is dead. Turning traces off does not remove what was kept: it ages out after seven days.

Cloudflare bills traces with the logs from one shared allowance of ingestion and storage, so a lower rate keeps the volume and the bill down. On a Free plan Cloudflare stops keeping any of it, the logs included, once the day's allowance is used, so traces at a rate of 1 can use up what the logs need after a stall.

## Taking a newer version

**Version 0.4.23 seals credentials** (traces section above). Before the apply that brings it: make the credential key (`bun vendor/space/packages/workspace/scripts/credential-key.ts production`, once), add `"credentials": { "key": "SPACE_CREDENTIAL_KEY" }` under `secrets` in the install file, and back the secrets file up. The apply pushes the key; an install that skips this keeps working as it was and refuses only to connect a Gmail account or turn notifications on, saying why. The first daily pass after the key is in place seals the tokens and browser keys already kept; nothing is migrated and nothing needs a restart by hand.

```sh
bunx @zabaca/zbc update space
bun install
bunx @zabaca/zbc apply production space
```

The update pulls the newest version over `vendor/space/` and keeps what you changed there; a conflict is an ordinary git merge conflict. It then lists the files that are your own and the files that differ from the version pulled. Your install's files are outside `vendor/space/` and are never touched. Read the stores' counts before and after an apply that brings a new version (`vendor/space/packages/inbox/docs/runbooks/`).

## Working an install from the command line

The scripts that read or change a deployed install are told which one by its declaration's path, and guess nothing:

```sh
SPACE_DECLARATION=$PWD/packages/infra/environments/production/workspace.json bun vendor/space/packages/inbox/scripts/inbox.ts mailbox
```
