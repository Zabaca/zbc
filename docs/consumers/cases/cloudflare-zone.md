# cloudflare-zone — upgrade

**Consumers:** ceo, leeandco, qom, radiolo, stiqr, web, varnick (frozen at 2026-10-19)  ·  **Declared in production by:** ceo, leeandco, qom, radiolo  ·  **Applied by runbook:** stiqr, web

*main* is `packages/cli/templates/infra/modules/cloudflare-zone/index.ts` at
a38b837.

## What they needed

**Creating the zone** (leeandco, qom, radiolo, varnick): closed by #192. Three
client domains registered elsewhere were onboarded three ways: leeandco's fork
created its zone on the first apply, qom added one in the dashboard, "the one
piece of the account not created from this repo", and radiolo made one with a
single API call the day before the key shipped.

**A few records in a zone someone else also writes** (ceo). Main's module is
authoritative over the whole zone and reports every record it did not declare
as drift. ceo's zone is also written by another repo and by wrangler's custom
domains, so it wrote a module that owns only the names it declares.

**Taking over a name another record holds** (leeandco, stiqr, web). Replacing
a CNAME by an AAAA, or attaching a Worker to a hostname that already has a
record, each took a deletion by hand first.

**Zone settings** (ceo): closed before the last run; ceo has not moved over.

## The interface, from three implementations

**Zone creation** is one design in two copies. leeandco's fork and varnick's
`client-account` both descend from foundry's module, and main's #192 follows
leeandco's shape: creation inside `cloudflare-zone`, one zone per instance,
`POST /zones` with the declared account and `type: 'full'`, the wrong-account
refusal ordered before any create, no `destroy`, and `zoneCreated`,
`zoneStatus` and `nameServers` as outputs with the nameserver pair printed on
every apply. They differ on the default: leeandco's `createIfAbsent` is `true`,
main's `false`. varnick's creates in a separate module over every zone of the
account, with a lookup filtered to that account
([single-consumer-modules](./single-consumer-modules.md)).

**A per-record module** has one implementation, ceo's `cloudflare-dns-record`:

- `zone` (a name), `apiToken: { secret }`, `records[]` of
  `{ type, name, content, proxied, ttl }`, types A, AAAA, CNAME and TXT.
- A name with no record of the declared type gets one; a record of that type
  with other content is updated.
- A name holding a record of another type, or several records, is refused with
  the name and what is there.
- Nothing is deleted, and the rest of the zone is never read.

The same situation appears four more times without a module: three repos whose
Worker hostname is a record in another repo's zone instance
([engine-apply-scope](./engine-apply-scope.md)), and lofi's choice of a
wrangler custom domain so that it needs no record declared elsewhere
([cloudflare](./cloudflare.md)).

**Takeover** is one procedure seen three times. web's and stiqr's runbooks
(stiqr's cites web's) delete the old record and attach the Worker's custom
domain at once, because the attach fails with code 100117 and the API rejects
`override_existing_dns_record`. leeandco's zone instance tells the operator to
delete three A records and a CNAME by hand before applying, because a CNAME
excludes every other record at its name.

## What it takes upstream

1. **Zone creation: closed by #192.** `createIfAbsent` (main :259), `POST
   /zones` with `type: 'full'` (:717-720), an absent zone still a hard error by
   default and the error naming the key (:778-783), `zoneCreated` and
   `zoneStatus` beside `nameServers` (:742-746). `registry.json:10` now names
   Zone Settings Read. radiolo leaves the key unset: its zone exists and its
   DNS token holds no Zone Write. Still open:
   - A zone held in another account reads as absent to an account-owned token,
     so the wrong-account refusal cannot fire for it (:252-257). Whether
     `POST /zones` then refuses or makes a second, pending zone is unverified.
   - Whether `POST /zones` refuses an existing name in the same account has
     only been stubbed in tests.
   - Main's other zone lookups check no account
     (`cloudflare-tunnel/index.ts:335-346`, `cloudflare-token/index.ts:277-283`),
     and `cloudflare-api` exports no lookup to share.
2. **A few records, the rest ignored.** Main states that a per-record module is
   not offered (:17-20), and an undeclared record is printed as drift on every
   apply (:884-894). ceo cannot use the built-in for one name without declaring
   the whole zone and importing a minted token: `apiToken` is `{ from, output }`
   only, by stated intent (:213-224), where `cloudflare-access` now also takes
   `{ secret }` ([cloudflare-token](./cloudflare-token.md) has the table).
   Open: a second module, or a mode of this one that reports no drift.
3. **Delete first at a blocked name.** Main pairs actual and declared records
   within a `(type, name)` group (:448-457), creates before it deletes
   (:870-880) and deletes only under `allowDelete` (:884-893). A CNAME
   replaced by an AAAA is therefore a create plus an undeclared CNAME; whether
   Cloudflare accepts the create while the CNAME stands is untested (leeandco
   records the refusal in the other direction, a CNAME where an AAAA sits). For web and stiqr, main's `routes` plus a zone record
   move the takeover here without removing it: it is still an `allowDelete`
   deletion, and nothing under `templates/infra/modules` calls
   `workers/domains` or handles 100117. Who owns a hostname, custom domain or
   route plus record, is [cloudflare](./cloudflare.md)'s; deleting without a
   standing `allowDelete` is
   [engine-undeclared-state](./engine-undeclared-state.md)'s.
4. **Zone settings and SRV records: closed before the last run** (ed8ce39,
   #128; eb1770c). Main's `settings` is a closed list of four (:188-202); ceo's
   `zoneSettings`, on its `cloudflare` fork, is an open record of any setting
   id, with one use, `always_use_https`, which main's list covers. Moving it
   needs what item 2 needs.

Outside any module: radiolo's registrar sequence (DNSSEC off, wait out the DS
TTL, then change nameservers) and leeandco's comparison of DNS answers before a
nameserver change (`packages/infra/scripts/compare-dns-answers.sh`;
[engine-undeclared-state](./engine-undeclared-state.md)). The Zero Trust organisation radiolo switched on by hand is
[cloudflare-access](./cloudflare-access.md)'s.

## Evidence

- **ceo** (`cloudflare-dns-record`, novel; copy mode; declared in production):
  `packages/infra/modules/cloudflare-dns-record/index.ts:6-17`, `:24`,
  `:48-60`, `:84-87`, `:95`;
  `packages/infra/environments/production/mail-dns.ts:13-20`. Zone settings on
  its `cloudflare` fork (`divergent`, nearestRev 86441be):
  `packages/infra/modules/cloudflare/index.ts:377-379`, `:745-750`;
  `packages/infra/environments/production/tour-guide.ts:29-37`.
- **leeandco** (`divergent`, nearestRev aefae28, through foundry's copy;
  declared in production):
  `packages/infra/modules/cloudflare-zone/index.ts:66`, `:259`, `:617`,
  `:639-641`, `:667`, `:673-681`;
  `packages/infra/environments/production/leeandcoconstruction-zone.ts:132-137`,
  `:207-214`.
- **qom** (main's module, `stale` at eb1770c; declared in production):
  `docs/adr/0007-one-root-token-mints-every-credential-in-the-client-account.md:43-45`;
  `packages/infra/environments/production/qualityom-zone.ts:39-46`, `:79`.
- **radiolo** (main's module, `current`; subtree; declared in production):
  `packages/infra/environments/production/zone.ts:4-8`, `:15-20`,
  `dns-token.ts:6-9`.
- **stiqr** (applied, by its runbook): `docs/runbooks/dns-cutover-stiqr.md:25-30`;
  `apps/frontend/wrangler.jsonc:16`.
- **web** (applied, by its runbook): `docs/runbooks/dns-cutover-zabaca.md:36-61`;
  `apps/web/wrangler.jsonc:38-39`.
- **varnick** (frozen at 2026-10-19, carried unchanged; `client-account`, never
  run; the module is [single-consumer-modules](./single-consumer-modules.md)'s):
  `packages/infra/modules/client-account/index.ts:40-64, 222-224, 252-259, 343-345, 365-390, 443-473`,
  `index.test.ts:161-168`; `client-domain/README.md:192-194` (registering
  varnick.com created its zone). Written in foundry (`7d55a3bc`, 2026-08-05,
  eighteen minutes after foundry's `cloudflare-zone`, `ccf1e566`), moved to
  varnick in `8e220fd` (2026-08-08).
- **main** at a38b837, under `packages/cli/templates/infra/modules/`:
  `cloudflare-zone/index.ts:17-20`, `:162` (SRV), `:188-202`, `:213-224`,
  `:237`, `:252-259`, `:448-457`, `:717-720`, `:742-746`, `:768-785`,
  `:870-894`; `cloudflare-zone/registry.json:10`;
  `cloudflare-tunnel/index.ts:335-346`; `cloudflare-token/index.ts:277-283`;
  `cloudflare-access/index.ts:105-108`.
