# engine-undeclared-state: engine

**Consumers:** ceo, claude-mitm-proxy, employee-hr, foothill-metabolic, leeandco, qom, railmid, splown, with lov, parley and radiolo for destroy guards; foundry, varnick (frozen at 2026-10-19) (13)  ·  **Deployed in production by:** ceo (one retirement by hand, one by its fork's destroy), employee-hr (applied), railmid (prune and lifecycle, applied); foothill-metabolic and leeandco act by hand; qom's leftover is untouched

zbc keeps no state: `zbc destroy` resolves only declared instances (`engine/destroy.ts:31-38`), and `zbc list` reads only the declaration. ADR-0017 deferred pruning until the engine knows which provider objects an instance owns (`:134-145`). Main has not added that. The consumers below had to find, or finish, what an apply or a destroy left.

## What gets left behind

| Left | By what | Who met it |
|---|---|---|
| Access application, service tokens | the module has no `destroy`, on purpose | ceo, employee-hr; claude-mitm-proxy when it tears down |
| DNS records | a tunnel's destroy leaves them; a zone reports and keeps them; a route's record can sit in another repository | ceo, leeandco; claude-mitm-proxy likewise |
| A Worker or sending domain in the old account | the instance file changed or was deleted | leeandco, qom |
| A per-PR Worker or database | a destroy that missed | foothill-metabolic |
| A Worker secret no longer listed | nothing deletes it | ceo |
| A non-empty bucket | the refusal is logged as "skipped" | ceo |
| A declared record with no Worker behind it | two owners of one hostname | zbc itself |

**ceo** retired a set of production instances on 2026-12-17. `zbc destroy` took the Workers, email, tunnel and emptied buckets; two Access applications, two service tokens and three tunnel hostnames went by API or by hand. It also records the general rule: destroy first, from a checkout that still has the file. foothill-metabolic wrote down the same order.

**The last row is zbc's own.** stiqr was shut down on 2026-12-07 and its Worker destroyed, but this repository's `zabaca-zone.ts:98` still declares its placeholder record, and the name answered 522 on 2026-12-23. claude-mitm-proxy's record (`:83`) is declared here in the same way, apart from its Worker.

## The interface, where implementations agree

**Retiring an Access application**, twice, with separate code: employee-hr's `retireAccessDomains` and ceo's `access.removeOnDestroy` (used once; its refusals came after). Both delete only when a key says so, match the exact hostname, refuse a contradiction before the first call, and remove the gate last: employee-hr after the deploy that opens the hostname, ceo after proving the Worker is gone.

**Sweeping**, four times (ceo's since-deleted script, foothill-metabolic, leeandco, foundry frozen). They agree that a person decides each deletion, and that `allowDelete` is, in leeandco's words, "a standing permission". They disagree on how ownership is known: a list, a name suffix, a runbook, a marker.

## What it takes upstream

1. **A destroy that reports what it left.** Twelve built-ins define one. Six log a failed delete and return (`cloudflare/index.ts:1584-1592`, `turso/index.ts:206-211`, `d1/index.ts:425-436`, `r2/index.ts:178-191`, `cloudflare-email/index.ts:533-603`, `fly/index.ts:426-429`), `incus-storage-pool/index.ts:150-152` returns silently, and the engine prints `destroyed` (`engine/destroy.ts:114`). They swallow because the engine stops at the first failure (`:110-112`). ceo's `r2-keys` shows the other way: try every item, then throw naming what still stands.
2. **Retire an Access application**, as an irreversible action with those refusals. Main declines a `destroy` because it "takes the lock off the door" (`cloudflare-access/index.ts:106-107`); that reason ends when the Worker is gone. Main's `cloudflare` destroy never touches the hostname's gate (`cloudflare/index.ts:1562-1594`).
3. **Stored credentials.** `cloudflare-stored-token` and the Access token `mint` creates have no destroy, so a removed instance leaves them live. The revoke verb is [engine-verbs](./engine-verbs.md)'s.
4. **Reporting inside one module.** `r2`'s `lifecycle` replaces the whole rule set and never reads the live one (`r2/index.ts:83-88,144-154`), so a dashboard rule vanishes unreported; whether Cloudflare's default multipart rule goes too, and whether `[]` is accepted, is untested (railmid uses the key). With `pruneCustomDomains` off, an undeclared domain is not reported (`cloudflare/index.ts:1240`). A secret dropped from `workerSecrets` is never mentioned.
5. **Deletion as one act** on `cloudflare-zone` and `cloudflare-access`, beside the standing `allowDelete` (`cloudflare-zone/index.ts:237,885`; `cloudflare-access/index.ts:346,1595`). leeandco sets the flag uncommitted for one apply.
6. **A census.** `zbc list --json` names instances, not provider identities (`commands/list.ts:11-22`), and no module can list what exists in its scope (`types.ts:280-296`). foothill-metabolic's sweep and foundry's censuses need both halves.
7. **Adoption**, the reverse: a live resource into an instance file. No command (`src/index.ts:20-29`); ceo's OBS capture is the one example ([single-consumer-modules](./single-consumer-modules.md)).

## Guarded by prose where `retain` exists

`retain` (#193) is set by ceo and web. parley, radiolo and splown have it in their engine and warn against `zbc destroy` in a comment instead. **radiolo's comment is wrong**: it says destroy cannot reach a database it calls impossible to recreate, and `d1` resolves the token exactly as apply does (`d1/index.ts:410-411`). foothill-metabolic's and lov's engines predate the key. Open: should `zbc list` or `init` prompt for it on a module that holds data?

## Closed since the last run

- **A Worker's undeclared custom domains**, `pruneCustomDomains`, #247: railmid, whose fork it was. Not taken by cedarpad and splown, which check by hand.
- **Does wrangler detach a dropped domain?** Main now states it does not (`cloudflare/index.ts:938-944`).

Open questions: whether `wrangler delete` removes container applications (`cloudflare/index.ts:1577` says yes, `templates/apps/walgit/README.md:1130-1141` no); whether D1's list answers a token without the scope with an empty success, which destroy reads as gone (`d1/index.ts:417-423`); why foothill-metabolic's destroys missed. Elsewhere: email's zone-wide destroy ([cloudflare-email](./cloudflare-email.md)); delete before create, and one hostname with two owners ([cloudflare-zone](./cloudflare-zone.md)).

## Evidence

- **ceo** (2ece5ca): `packages/infra/environments/ryzen-9/README.md:3621,3800-3801`; `packages/infra/modules/cloudflare/index.ts:671,1006-1066` (no instance sets the key now); `packages/infra/modules/r2-keys/index.ts:408-441`; `retain` at `packages/infra/environments/ryzen-9/ovh-1-server.ts:24`, `production/key-broker.ts:116`.
- **claude-mitm-proxy** (f15754d; its ADR retires the environment): `docs/adr/0031-the-proxy-takes-its-state-from-the-cluster-and-the-fleet-is-retired.md:31`; `packages/infra/environments/production/fleet.ts:16-19`.
- **employee-hr** (9d386e1; applied): `packages/infra/modules/cloudflare/d1-access.ts:155-191`; `packages/infra/modules/cloudflare/index.ts:669,696,865-867`.
- **foothill-metabolic** (51c7423; by hand): `scripts/check-orphan-previews.sh:3-4,24-25,33-38,54-58,73-74`; `docs/decisions/0023-retire-foothill-inbox.md:24-28`; `packages/infra/environments/production/foothill-inbox-raw.ts:3-7`.
- **leeandco** (3d4d3a2; by hand), under `packages/infra/environments/production/`: `leeandcoconstruction-zone.ts:52-54,164-175,219-222`; `leeandco.ts:20-26`; and `docs/runbooks/remove-zabaca-sending-subdomain.md:1-19`.
- **qom** (1175bef): `packages/infra/environments/production/qom.ts:49-54`.
- **railmid** (a78f08e; applied): `packages/infra/environments/production/railmid.ts:167`, `railmid-tapes.ts:45`.
- **splown** (d9669f9): `docs/follow-ups.md:7-14`; `packages/infra/environments/production/feed.ts:31`; `CLAUDE.md:37`. **cedarpad** (2b594c0): `packages/canvas/scripts/deploy.sh:32-34`.
- **parley** (2a58bf7): `packages/infra/environments/production/parley.ts:17`. **radiolo** (417c060): `packages/infra/environments/production/admin-db.ts:29-31`. **lov** (8295085): `packages/infra/environments/production/lov-email.ts:36-37`. **web** (59fc638): `packages/infra/environments/production/web-contracts-db.ts:19`.
- **stiqr** (0c87882; shut down 2026-12-07, archived; history): the custom domain at `apps/frontend/wrangler.jsonc:13-16`; main's record at `packages/infra/environments/production/zabaca-zone.ts:98`. How the record came to be live again is not shown.
- **foundry** (frozen at 2026-10-19), under `packages/infra/environments/`: three censuses of one design, run in its test suite: `ryzen-9-live-tailnet-routes.test.ts:13-67,376-517`; `ryzen-9-live-guest-owners.test.ts:26-38,105-112,346-361,459-535`; `ryzen-9-live-access-applications.test.ts:34-55,74-180,229-282`. An empty provider answer counts as unanswered in all three.
- **varnick** (frozen at 2026-10-19; unapplied): `packages/infra/modules/client-account/index.ts:459-492`; `client-preview/index.ts:290-314`.
- **main** at d450030. `engine/`, `commands/` and `src/` are under `packages/cli/` (the first two in its `src/`); `templates/` is `packages/cli/templates/`; `types.ts` is under `packages/cli/templates/infra/src/`; `<module>/index.ts` under `packages/cli/templates/infra/modules/`. The destroys that throw on failure: `cloudflare-token`, `cloudflare-tunnel`, `gcp-service-account`, `queue`, `vm`.
