# engine-undeclared-state — engine

**Consumers:** ceo, foothill-metabolic, leeandco, qom, railmid; foundry (frozen at 2026-10-19) (6)  ·  **Deployed in production by:** railmid declares its prune in production; ceo, foothill-metabolic and leeandco act by script or by hand; qom's leftover is untouched; foundry's censuses ran in its test suite (frozen).

zbc keeps no state: a fresh clone plus `zbc apply` must reproduce the world (`CONTEXT.md:12-13`), and `zbc list` reads only the declaration (`commands/list.ts:23-31`). ADR-0017 deferred pruning until the engine knows "which provider objects an instance *owns*" (`ADR-0017:134-145`). main has not added it.

## What they needed

Each holds live resources no instance names, and needed to compare what the provider holds with what should exist, then remove the difference once, on a person's decision, each item checked first.

- **ceo** runs a script that lists, and with `--delete` removes, Access applications, a tunnel, DNS records, a Worker, a KV namespace and account tokens that were never instances or whose instances are gone. Every object must match what the run expects, or all is refused; it mints a one-hour scoped token for the run.
- **foothill-metabolic** runs by hand a sweep flagging each `-pr-<N>` Worker or Turso database whose PR is no longer open: the close-time `zbc destroy preview` cleans up "most of the time, not always". It prints the delete commands and runs none. Destroying needs the instance file and the PR number.
- **railmid** deletes, after each deploy, the Worker's custom domains its `wrangler.jsonc` no longer names (`pruneCustomDomains` in its vendored `cloudflare`).
- **leeandco** deletes undeclared DNS records by hand, or with `allowDelete: true` set uncommitted for one apply, because the flag is "a standing permission". Its move to another account left the old Worker live as the rollback, and deleting the old sending subdomain's instance file put that subdomain beyond zbc: a runbook is the only record of its identifiers.
- **qom** left its old Worker live after the same kind of move; nothing in the repo names it, so nothing there can destroy it.
- **foundry** (frozen) ran three censuses of one design in its test suite (incus guests, Access applications, tailscale serve routes), each failing on anything live that nothing declares or exempts.

Linked, owned elsewhere: wrangler leaving a removed custom domain attached, as cedarpad also records, and ceo's `classHome` ([cloudflare](./cloudflare.md)); retiring an Access application at employee-hr ([cloudflare-access](./cloudflare-access.md)); a d1 destroy that cannot fail at foothill-metabolic ([d1](./d1.md)); lov's instance that must never be destroyed ([engine-apply-scope](./engine-apply-scope.md)).

## The interface, from four implementations

ceo's and foothill-metabolic's scripts, leeandco's runbooks and foundry's censuses, written apart. Where they agree:

- **An empty read is no answer.** Cloudflare answers a token without the scope with an empty success: foundry treats an empty list as unanswered and ceo refuses a run whose expected object is missing. foothill-metabolic's `curl -s … or []` reads a refused token as zero Workers, as main's list-then-delete destroys read an empty list as absence (`d1/index.ts:375-379`, `queue/index.ts:290-294`).
- **The declared side is rebuilt by hand**: ceo hard-codes it, foothill-metabolic templates names, foundry read each instance file's `config`.

Where they disagree:

| | Ownership is known by | Deletion |
|---|---|---|
| ceo | a list written into the script | `--delete`, all or nothing |
| foothill-metabolic | the `-pr-<N>` suffix and the PR's state | none; commands printed |
| railmid | a parent: the deployed Worker's domains | a standing key in `apply` |
| leeandco | a runbook | by hand, or one uncommitted `allowDelete` |
| foundry | a marker on the resource, else a leased list | a person's act |

main has two of the forms, each inside one module. By parent: `cloudflare-zone` and `cloudflare-access` report each undeclared member and delete only with `allowDelete: true` (`cloudflare-zone/index.ts:237,883-895`; `cloudflare-access/index.ts:284,1382-1391`), and `gcp-service-account` prunes keys to `maxKeys` (`:79-85,240`). By prefix: `cloudflare-email` marks its rules `zbc:` (`:110`), never reports one it stopped declaring, and its destroy deletes every `zbc:` rule on the zone, whichever instance wrote it (`:468`).

## What it takes upstream

1. **A destroy that reports what it left.** Twelve built-ins define `destroy`. Six log a failed delete and return (`cloudflare/index.ts:824-834`, `turso/index.ts:206-211`, `d1/index.ts:380-391`, `r2/index.ts:91-104`, `cloudflare-email/index.ts:473-475,527-529`, `fly/index.ts:426-429`), `incus-storage-pool/index.ts:150-152` returns silently on a failed listing, and `queue` leaves the queue by design (`queue/index.ts:310`); the engine then prints `✓ … destroyed` (`engine/destroy.ts:113`). They swallow because the engine stops at the first failure (`:109-111`; `r2/index.ts:85-87`). The change attempts every instance and exits non-zero naming each still standing, turning the scaffolded cleanup job (`templates/workflows/preview.yml:69-86`) red on a miss.
2. **`zbc list --json` carries identity.** `ListedInstance` has no config (`commands/list.ts:10-21,64-72`), though `list.test.ts:10-12` says foothill-metabolic's reconciler "needs exactly this set". It would still need one listing per open PR.
3. **A census hook.** A module function lists what the provider holds in the instance's scope; the engine reports what no instance declares, converging nothing. An action has the imports edge but sees only its own instance and returns nothing (`engine/actions.ts:116-138`; `types.ts:8`).
4. **Deletion as one act**: an `irreversible` action on `cloudflare-zone` and `cloudflare-access` for the undeclared members, beside `allowDelete`. An action takes no input ([engine-verbs](./engine-verbs.md)), so it deletes what it finds, not the lines the operator read. `cloudflare-zone` creates and updates (`:872,878`) before it deletes (`:883`), so even `allowDelete` cannot swap leeandco's CNAME for an AAAA ([cloudflare-zone](./cloudflare-zone.md)).
5. **The deploy module's own leftovers.** main's `cloudflare` has no custom-domain call; `routes` is deliberately a route (`cloudflare/index.ts:621-626,724`), a different mechanism from railmid's. The change reports the Worker's undeclared custom domains and deletes on opt-in.
6. **A retired instance.** `zbc destroy` resolves only declared instances (`engine/destroy.ts:30-38`), so reaching leeandco's subdomain means restoring its file. `retain` (#193) is the opposite rule.
7. **Adoption**: the census in reverse, a live resource into an instance file ([single-consumer-modules](./single-consumer-modules.md)).

New on main since the last run, each leaving something undeclared: a retained preview instance is never cleaned by the scaffolded job (`engine/destroy.ts:59-67`); `createIfAbsent` (#192) creates a zone the module, which has no `destroy`, cannot remove (`cloudflare-zone/index.ts:715,785`). Set pruning stays open as ADR-0017 left it. Closed since the last run: none.

Open:

- Does wrangler detach a dropped custom domain? railmid and cedarpad say not; unobserved.
- Does `wrangler delete` remove container applications? `cloudflare/index.ts:817` says yes, `templates/apps/walgit/README.md:1104-1107` no.
- Does D1's list answer a scope-less token with an empty success, which `d1`'s destroy reads as gone?
- Why did foothill-metabolic's destroys miss: the swallowing, the first-failure abort, or `cancel-in-progress` (`preview.yml:9`) cancelling a run?
- Do other companies have several writers to one account and one auditor?

## Evidence

- **ceo** (88a55e3; script): `packages/infra/scripts/cloudflare-retire.ts:11-17,227,312,369-372`.
- **foothill-metabolic** (1637bc0; preview, by hand): `scripts/check-orphan-previews.sh:3-4,17-18,24-25,33-38,54-58,73-74`; `docs/decisions/0023-retire-foothill-inbox.md:24`.
- **railmid** (5c82972; declared in production; `cloudflare` divergent from f064805): `vendor/zbc/modules/cloudflare/index.ts:460,486,555,731-739`; `packages/infra/environments/production/railmid.ts:73-81,150`; `apps/server/wrangler.jsonc:56-57`.
- **leeandco** (eaa5958; by hand), under `packages/infra/environments/production/`: `leeandcoconstruction-zone.ts:132,166-172,219-220`; `leeandco.ts:20-26,64-72`; `docs/runbooks/remove-zabaca-sending-subdomain.md:1-19`; `docs/runbooks/apply-order.md:38`.
- **qom** (df32a96): `packages/infra/environments/production/qom.ts:49-54`; `docs/adr/0006-the-site-moves-to-the-clients-domain-and-account.md:38-41`.
- **cedarpad** (aa55fa6; linked): `packages/canvas/wrangler.jsonc:10-12`; `packages/canvas/scripts/deploy.sh:32-34`.
- **foundry** (frozen at 2026-10-19; production, in `bun run test` on ryzen-9), under `packages/infra/environments/`:
  - censuses: `ryzen-9-live-tailnet-routes.test.ts:13-35,37-67,290-303,376-456,458-517`; `ryzen-9-live-guest-owners.test.ts:26-38,105-112,346-361,459-535`, the marker read from `config`, not `expanded_config`, at `:105-112`; `ryzen-9-live-access-applications.test.ts:34-55,74-84,91-180,229-243,264-282`; registered at `machine-asserted.test.ts:73-74,83-85`; foundry `docs/adr/0026-a-guest-is-converged-by-the-repo-that-owns-it.md:62-65`. One design: 9c80b38c (serve routes, 2026-08-07), 1277a5f1 (incus, "the same structure", 2026-08-18), eca8e469 (Access, 2026-08-23).
  - the account: the leases at `ryzen-9-live-access-applications.test.ts:91-150` name cedarpad, agent-lab, ceo, web, games, tax and claude-mitm-proxy, and the one at `:140-149` records a `cloudflare-access` limit ([cloudflare-access](./cloudflare-access.md)); the root token and the token minted per run: `ryzen-9/access-token.ts:5-9`, `ryzen-9-live-access-applications.test.ts:184-198`.
  - left live: `docs/adr/0029-the-unattended-inference-consumers-are-decommissioned.md:172-173`; `ryzen-9-live-tailnet-routes.test.ts:379-386`, the routes down at `:393-400`; the application and its tunnel still pending at `ryzen-9-live-access-applications.test.ts:169-180`. Runners: the message of ff1583a7 (2026-08-20), read on ryzen-9; `packages/infra/modules/github-runner/index.ts` defines no `destroy`.
- **varnick** (frozen at 2026-10-19; unapplied; written in foundry, 7d55a3bc, 2026-08-05): `packages/infra/modules/client-account/index.ts:54-64,189-196,459-473,475-492` (fails the apply on an undeclared zone, deleting nothing); `client-preview/index.ts:290-314` (set pruning inside a name prefix).
- **main** (a38b837): short paths resolve under `packages/cli/src/` (`engine/`, `commands/`), `packages/cli/` (`templates/`) and `packages/cli/templates/infra/modules/` (`<module>/index.ts`); `types.ts` is `packages/cli/templates/infra/src/types.ts`. The five destroys that throw: `cloudflare-token/index.ts:352`, `cloudflare-tunnel/index.ts:420`, `gcp-service-account/index.ts:297`, `vm/index.ts:685`, `queue/index.ts:288`. The engine's gap in a module's words: `host-symlink/index.ts:93` ("engine prunes nothing"). A full destroy that aborts can strand what it applied on demand: `packages/cli/CHANGELOG.md:144-146`. No built-in declares `actions`.
