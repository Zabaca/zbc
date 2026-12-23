# cloudflare-zone: upgrade

**Consumers:** ceo, crux, leeandco, qom, radiolo, web, varnick (frozen at 2026-10-19)  ·  **Declared in production by:** ceo, leeandco, qom, radiolo (an instance); crux and web (a hostname in a zone zbc's own instance declares)  ·  **Applied:** leeandco, qom, crux; web by runbook; ceo and radiolo not shown

stiqr was shut down on 2026-12-07 and is history here. Main's module changed only in punctuation since the last run; nothing below closed.

## What is still needed, and by whom

Bare line numbers are main's `packages/cli/templates/infra/modules/cloudflare-zone/index.ts`.

**1. A few records in a zone others also write** (ceo). The module is authoritative over the whole zone: one instance owns every record (`:17-20`), and one it did not declare is printed as drift on every apply, or deleted under `allowDelete` (`:884-895`). ceo's mail server needs a few names in the zone zbc's own instance already owns, so it wrote `cloudflare-dns-record`, with four instances there:

- `zone` by name, `apiToken: { secret }`, `records[]` of `{ type, name, content, proxied, ttl, priority }`; types A, AAAA, CNAME, TXT, and since 2026-12-17 MX.
- A missing record is created and a changed one updated. Several records of the declared type at a name are refused, and so is a CNAME beside anything.
- Nothing is deleted, and the rest of the zone is never read.

One implementation, but main has the same behaviour inside `cloudflare-tunnel`, which writes only its own CNAMEs and refuses a name something else holds (`cloudflare-tunnel/index.ts:205-240`, `:354-377`).

**2. One hostname with two owners** (crux, web, ceo; stiqr as history). A Worker's `custom_domain` makes wrangler create the DNS record. Our own `zabaca-zone.ts` was transcribed from what the zone then served, so it also declares records for crux's hostname (`:93`), for both of web's (`:77-78`), for at least one of ceo's (`:97`) and for stiqr's (`:98`). While the Worker is up, both agree and nothing shows. stiqr's `zbc destroy` took the Worker and its domain, yet on 2026-12-23 the name still resolved and answered 522, as a proxied placeholder with no Worker does. Whether a zone apply put the record back or it was never removed is not shown.

The other way round is not free either: lofi, parley and most of ceo's Workers attach custom domains in that zone which the file does not declare, and by the code each prints as drift on every zone apply (`:890-893`; no log read). Main refuses `custom_domain` as an instance route for this reason (`cloudflare/index.ts:428-434`), but cannot see one written in another project's wrangler file, and nothing reports a declared placeholder that no Worker answers.

**3. Taking over a name another record holds** (leeandco, web; stiqr as history). Always by hand. web's runbook, which stiqr's cites, deletes the old record and attaches the custom domain at once, because the attach fails with code 100117 and the API rejects `override_existing_dns_record`. leeandco's instance has the operator delete three A records and a CNAME before applying.

Main pairs records within a `(type, name)` group (`:448-457`), creates (`:871-874`) before it deletes (`:884-888`), and deletes only under `allowDelete`. So a CNAME replaced by an AAAA is a create followed by an undeclared CNAME; whether Cloudflare accepts that create was never tested. Nothing on main mentions 100117; `pruneCustomDomains` (#247) only detaches.

**4. A zone lookup that checks the account.** `cloudflare-zone` refuses a zone in another account (`:770-777`). Three other modules look a zone up by name and compare no account: `cloudflare-tunnel/index.ts:356-367`, `cloudflare-token/index.ts:297-313` and, since #247, `cloudflare-email/index.ts:240-254`. The last two also take the first result without comparing the name. `cloudflare-api` exports no lookup to share. ceo's two modules repeat the gap. It bites only a token that can read two accounts, and no incident is recorded.

## Open questions

- Item 1: a second module, or a mode of this one that owns only what it declares? Either way a zone instance elsewhere still calls the record drift, unless it can be told a name has another owner. That one key would also serve item 2.
- Does the placeholder record belong beside a custom domain at all? Main's docs say route plus record; eleven consumers use custom domains ([cloudflare](./cloudflare.md)).
- `createIfAbsent` against a zone held in another account: an account-owned token sees nothing, so the refusal cannot fire (`:252-257`). What `POST /zones` then does is unverified.

For zbc itself, no design needed: drop stiqr's line from `zabaca-zone.ts` and remove the live record by hand; with `allowDelete` off, deleting the line alone only reports drift.

## Closed earlier

- Creating the zone: `createIfAbsent`, default false (#192). leeandco still runs its own (default true); qom and radiolo made their zones by hand before it.
- Zone settings and SRV records: ceo still sets one setting through its `cloudflare` fork, twice; main's list covers it (`:188-202`).

Elsewhere: deleting an undeclared record without a standing `allowDelete`, [engine-undeclared-state](./engine-undeclared-state.md); a dry run, and records another repo's zone file holds, [engine-apply-scope](./engine-apply-scope.md).

## Evidence

Consumer paths are under `.consumer-survey/repos/<id>/`; `P` is `packages/infra/environments/production`. Main is `d450030`.

- **ceo** (`cloudflare-dns-record`, novel; declared in production): `packages/infra/modules/cloudflare-dns-record/index.ts:6-19` (rules), `:25-36` (schema), `:53-77` (plan), `:96`, `:109-111` (lookup, no account check), `:117`; `P/mail-ovh-dns*.ts`. Its tunnel module: `packages/infra/modules/cloudflare-tunnel/index.ts:145-147`. Settings on its `cloudflare` fork: `packages/infra/modules/cloudflare/index.ts:575-577`, `:989-991`. A hostname declared twice: `packages/recon/wrangler.jsonc:93`.
- **crux**: `apps/cloud/wrangler.jsonc:32-42`.
- **web**: `apps/web/wrangler.jsonc:34-40`; `docs/runbooks/dns-cutover-zabaca.md:36-61` (applied 2026-07-30).
- **stiqr** (history, frozen at 0c87882): `apps/frontend/wrangler.jsonc:13-16`; `docs/runbooks/dns-cutover-stiqr.md:25-30`; the shutdown is recorded in an unmerged README note.
- **leeandco** (fork, nearestRev aefae28; applied): `packages/infra/modules/cloudflare-zone/index.ts:66`, `:259`, `:667`, `:673-679`; `P/leeandcoconstruction-zone.ts:132-137`, `:207-214`.
- **qom** (stale; applied): `docs/adr/0007-one-root-token-mints-every-credential-in-the-client-account.md:47-49`.
- **radiolo** (0.30.2): `P/zone.ts:4-8`, `:41-48`; `P/dns-token.ts:6-9`.
- **lofi**: `wrangler.jsonc:9-12`. **parley**: `wrangler.jsonc:10`.
- **varnick** (frozen at 2026-10-19; `client-account`, never run): creates a zone in a module of its own; [single-consumer-modules](./single-consumer-modules.md) has it.
- **main**: `:235-237`, `:259`, `:715-733`, `:738-757` (outputs), `:768-785`; `packages/infra/environments/production/zabaca-zone.ts:49-54` (`allowDelete` off), `:62-98`.
