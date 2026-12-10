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

**A machine's door** (Claude's script, a bridge, the Clients, leads and reads doors, and each connected chat's door) is an Access application that admits one service token. Its entry in the install file names three things: `application`, `token`, and `secret`, the name the token's secret is held under in the environment's sops file. Cloudflare shows a token's secret once, so the token is made by the door instance's action, which stores it under that name without printing it: `bunx @zabaca/zbc run <env> <the door's instance> mint`, then commit the secrets file. An apply finds the token and stops, saying to mint, when it is absent. If the secret is lost, `bunx @zabaca/zbc run <env> <the door's instance> rotate --yes` makes a new one and the old stops working at once. Where the machine's secrets are another environment's (a bridge that runs on a host of its own), the entry says `"secretHeldElsewhere": true` in place of `secret`: the door admits the token by name, and the token is made and rotated where its secret is kept. Where the secret is kept by another environment of the same project, the entry keeps `secret` and adds `"secretEnvironment": "<that environment's name>"`: the door's `mint` and `rotate` then store it in that environment's secrets file, and `secretHeldElsewhere` is left for a token another repository owns. The reads door (`readsDoor` in the declaration, `access.reads` in the install file) is read by a warehouse that is not an apply and so sends the token's id and secret as the two headers Access takes: its entry may add `clientId`, the sops name the token's id is also stored under (a different name from `secret`), and the same `mint` stores both.

The space is applied by hand, by a person who then looks at it; it is not a step of CI. A change to the declaration (a person added or removed) reaches the space only when it is applied.

## Turning a part on

Each part is a change to the declaration and, where it needs a store or a secret, to the install file, then an apply. `zbc list` shows the instances the change adds, and each new instance needs its one-line file beside the others (copy one and change the key). The invented company in `vendor/space/packages/workspace/northfield/` has every part on, and its three files are the worked example.

| Part | What it needs |
|---|---|
| A business mailbox | The mailbox in the declaration, a raw-mail bucket and a delivery-report queue in the install file (instances `inbox-raw` and `inbox-delivery`), and a routing rule in your zone that sends the address to the Worker by its name, added after the apply |
| A connected chat | The `connectedChats` switch and a `connectedChats` list in the declaration (for each chat an `id`, a `name`, a `path` for its door, optionally an `icon`, the `person` it listens as and the `people` also on its channels), and in the install file `access.chats`, an entry for each id naming its application, token and secret like any machine's door. Each chat's door is its own instance, `space-chat-<id>-access`, with its own token: mint it with `bunx @zabaca/zbc run <env> space-chat-<id>-access mint`. A bridge, a program on a machine of your own, then pushes that chat's rooms and messages through its door (`vendor/space/packages/meet/docs/chat-wire.md`) |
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

- A statement's span carries its SQL statement text and its bindings, the values the statement was given: a search's words, an address, the text of a message.
- **Credentials that pass through a statement as a value are kept too**, for the seven days, readable by anyone in the account with access to Observability:
  - **A Gmail account's refresh token** (the credential to that mailbox), each time a mailbox is connected or reconnected, and only then. The inbox swaps it for an access token every hour, but that token is held in memory and sent in a request's header and body, which spans do not keep, so it is never in a statement.
  - **The calendar's push channel token**, each time a calendar's notification channel is made or renewed: about every six days for each notification channel. It only authenticates a push that makes the space read the calendar again.
  - **The mail server's push token** (an install with a mailbox on its own mail server), each time a mailbox's push subscription is made, verified or renewed: every few days for each such mailbox. It is also in the address of every push the server sends.
  - **A browser's notification keys** (its address and the two keys that encrypt a notification to it), each time a browser is added for notifications.
  - **Hashes of guests' sign-in credentials.** A session or a ticket is kept as a SHA-256 of a long random value, which cannot be worked back, and its hash is in a statement on every request that uses it. A guest's emailed six-digit code is kept as a SHA-256 of the address and the code, which can be worked back to the code by trying a million: it is good for ten minutes, so a trace is dangerous for those ten minutes only.
- A request's span carries its full address, so these are kept as they arrive: a signer's link, a booking's own link, a live connection's one-minute ticket, the mail server's push address with its token, and Google's one-use code on the return from connecting Gmail. The spans of the Worker's own outbound calls carry their addresses too (a Gmail search's words, calendar ids, which are usually addresses), and an incoming email's span carries its sender and recipient.

So **connect Gmail accounts with traces off**, or, if one was connected while they were on, revoke the Worker's access to that Google account and connect it again after traces are off. Turning traces off does not remove what was kept: it ages out after seven days.

Cloudflare bills traces with the logs from one shared allowance of ingestion and storage, so a lower rate keeps the volume and the bill down. On a Free plan Cloudflare stops keeping any of it, the logs included, once the day's allowance is used, so traces at a rate of 1 can use up what the logs need after a stall.

## Taking a newer version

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
