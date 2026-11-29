# engine-verbs — engine

**Consumers:** ceo, claude-mitm-proxy, crux, railmid, web; foundry, varnick (frozen at 2026-10-19) (7)  ·  **Deployed in production by:** none through zbc. Each act is a script or runbook step run by hand against production; varnick's never ran.

Actions ([ADR-0017](../../adr/0017-a-third-verb-and-a-value-typed-imports-edge.md)) first shipped in zbc-cli-v0.16.0. No built-in declares one. Two consumers do, independently: agent-lab's `stored-token` (`mint`, `rotate`; [cloudflare-token](./cloudflare-token.md)) and ceo's `talos`, `vm-image` and `qemu-vm` (`upgrade`, `apply-with-reboot`, `restart`, each `irreversible`; [talos-kubernetes](./talos-kubernetes.md), [incus](./incus.md)). Every act below is outside zbc.

## What they needed

A deliberate act on one declared resource, done by hand and never by `apply` or `destroy`:

- **crux** wipes its production D1 and restores one identity row, for schema changes additive DDL cannot express, and gives its product agent a standing read-only query path.
- **web** inserts a signing-link row and backfills agreement text in its production D1.
- **railmid** rotates one Worker secret without a release, and reads back what an apply set: a bucket's lifecycle rule, D1 rows, which secrets the Worker holds, an analytics dataset.
- **claude-mitm-proxy** rotates, revokes and forgets against its deployed control plane from a product CLI. Most of it is the product's; the overlap is an irreversible act that needs the environment's secret and the instance's URL.
- **ceo** names which step of a Durable Object class transfer one apply deploys.
- **foundry** and **varnick** (frozen): a single-use incus trust token; a price-capped domain purchase and a founding-operator mint.

Ad-hoc remote SQL under a token that lives as long as the command (leeandco, qom, radiolo) is [d1](./d1.md)'s; a Google OAuth consent step (employee-hr) is [gcp](./gcp.md)'s; ceo's `roll`, a config key standing in for an action, is [cloudflare-token](./cloudflare-token.md)'s.

## The interface, from seven implementations

Where they agree, already in `actions`:

- **A declared instance is the target**, though only crux reads it: its script imports the d1 instance file for `accountId` and `databaseName`, defensively, because `ModuleInstance.config` is `unknown`. web and railmid retype the database name; claude-mitm-proxy defaults the URL and does not read `deployUrl`.
- **The environment's secrets**: `sops -d` piped through `grep` (crux), sops in the CLI (claude-mitm-proxy), the operator's wrangler login (web, railmid). Reading a secret for a script is [cli-gaps](./cli-gaps.md)'s.
- **By hand**, never from CI.

Where they disagree, the config surface:

| | Gate | Input per run |
|---|---|---|
| crux | `--confirm <database name>`, "rather than `--yes`", checked before the token is read so a rehearsal needs no credential | `--email`, `--name` |
| web | none | client, email, slug |
| railmid | none; the order is the procedure (sops and commit first, or the next apply pushes the old value back) | one secret name |
| claude-mitm-proxy | per verb, not read | the verb's arguments |
| ceo | an unknown step is an error | a step number, in an environment variable |
| varnick, purchase | typed `--max-price`: "a confirmation flag people learn to add reflexively is not a gate" | none: flags mirror config |
| varnick, founding operator | a bootstrap secret, void once an operator exists | email, password, display name |
| foundry | refusals: already enrolled, token pending, tokens never expire | none |

Read-only acts are the larger group this run (railmid, crux). They are weak evidence of a module gap except where they prove a deploy, which is [cloudflare](./cloudflare.md)'s.

## What it takes upstream

1. **Input per run.** `ActionFn` is `(config, ctx)` (`types.ts:8`), and `zbc run` declares only `env`, `instance`, `action` and `--yes` (`commands/run.ts:20-37`), so web's mint has no way in. One shape: a zod `args` schema on `ActionDeclaration` (`types.ts:33-42`), parsed before the gate. `apply` has the same hole: `InstanceOptions` (`types.ts:263-296`) holds nothing per run, which is why ceo's step is an environment variable.
2. **The gate.** ADR-0017 chose `--yes` on purpose (`ADR-0017:155-158`). The alternative crux and varnick built: `confirm: (config) => config.databaseName`. main refuses after decrypting `secrets.yaml` (`engine/actions.ts:153`; gate `:109-114`) but before parsing config (`:116`), so a refusal needs a key and cannot name the database. Open: should it refuse first?
3. **The environment on the context.** `ApplyContextInput` is `secrets, imports, projectRoot` (`types.ts:98-102`); agent-lab restates the environment in config, unchecked against the one `zbc run` resolves (`commands/run.ts:49`).
4. **`d1`**, one consumer each: a no-input read of schema and row counts for crux's runbook (`query()` discards rows, `d1/index.ts:99-116`), and an irreversible `drop-all`. `migrationsDir` and `retain` (#193) removed part of the motive, not the wipe. Agents' open-ended reads (crux, web) need item 1. Open: should a built-in carry a production wipe?
5. **`cloudflare`**: push `workerSecrets` without the build and deploy the loop follows (`cloudflare/index.ts:754-798`, after `:654-661`), keeping its guards against wrangler exiting 0 after writing to a draft or another script (`:771-796`), which railmid's bare `secret put` lacks. railmid's `ANALYTICS_TOKEN`, a `cloudflare-token` output, would be re-applied and rolled first (`cloudflare-token/index.ts:292-317`).
6. **A credential that lives as long as the act**: varnick's 15-minute registrar token and the per-command D1 tokens [d1](./d1.md) carries. main's only `expires_on` is a comment (`types.ts:17`), and an import an action applies is left standing, `ephemeral` or not (`ADR-0017:94-99`, `engine/actions.ts:73-76`).
7. **A registrar purchase.** None upstream; one lineage ([single-consumer-modules](./single-consumer-modules.md)).

**Where an app's own act attaches.** crux's and web's acts write app tables. Only a module declares actions (`types.ts:255-257`): a consumer wraps `d1Module`'s bound `apply`, `destroy` and `ready` with its own `actions` (undocumented; crux's report could not confirm it works without a fork), forks `d1`, or adds an instance importing the database, whose required `apply` (`define-module.ts:19`) no-ops every `zbc apply`.

**Before any of this reaches them.** crux's and web's copy-mode engines and railmid's and claude-mitm-proxy's subtrees carry no `actions` ([distribution-drift](./distribution-drift.md)). In copy mode `zbc run`'s "declares none" error names `vendor/zbc/src` (`engine/actions.ts:88-93`). varnick has no `zbc.config.ts`, which `zbc run` (`commands/run.ts:39-47`) and `zbc secret get` (`commands/secret.ts:327-335`) need.

**Residue.** No built-in reads `ctx.outputValue` (`types.ts:153-164`), though `cloudflare-zone/index.ts:746` emits `nameServers` as an array, and only an action's test covers it (`commands/run.test.ts:196`). `ADR-0017:147-149` credits to #124 a change #114 made.

Closed since the last run: none.

## Evidence

Escape hatches, not forks, so no `nearestRev`.

- **ceo** (88a55e3; run by hand): `packages/infra/src/transfer.ts:27,42-47`; actions at `packages/infra/modules/talos/index.ts:819,827`, `vm-image/index.ts:522`, `qemu-vm/index.ts:423`.
- **claude-mitm-proxy** (83a56a7; against the declared `fleet` instance): `scripts/fleet.ts:55,167`; `AGENTS.md:31`; `packages/infra/environments/production/fleet.ts:34`; `vendor/zbc/src/types.ts`, no `actions`.
- **crux** (85719e7; run against production per its runbook, date not shown): `scripts/rebuild-production-db.ts:19-36,91-99,118-131`; `package.json:11-12`; `docs/runbooks/rebuild-production-database.md:54,126`; `.claude/agents/crux-product.md:134-135`; target `packages/infra/environments/production/d1.ts:19-20`; `packages/infra/src/`, no `actions`.
- **web** (c189ee7; the backfill's first remote run is recorded at `backfill-agreement-text.ts:108-112`): `apps/web/scripts/mint-contract-link.ts:33-34,131-141`; `apps/web/scripts/backfill-agreement-text.ts:103-125`; `packages/infra/src/`, no `actions`.
- **railmid** (5c82972; runbook procedures, no recorded run): `docs/runbooks/admin-tokens.md:206-228` (rotation), `:103,249,476` (`secret list`); `docs/runbooks/tapes-bucket.md:104,142-187`; `docs/runbooks/handle-reservations.md:116`; `README.md:3445`; `packages/infra/environments/production/railmid.ts:133`; `vendor/zbc/src/types.ts:3-5`, two verbs.
- **varnick** (frozen at 2026-10-19), no `zbc.config.ts` or `packages/infra/environments/`, engine `vendor/zbc/src/types.ts:3-5`; neither act is in foundry's checkout now:
  - purchase (foundry ef094227, 2026-08-06; varnick 93d7243, 2026-08-15; tests only): `packages/infra/modules/client-domain/purchase.ts:3-14,252-322,467-474,518-552`; `client-domain/index.ts:164-172`; `client-domain/README.md:99-114`; `package.json:14`.
  - founding operator (foundry 5992e6e8, 2026-08-05): `services/varnick-control-plane/README.md:18-19` ("Not yet deployed"), `:1786-1816`; `app.ts:627-655`; `env.ts:31-38`.
- **foundry** (frozen at 2026-10-19; da1a626c, ADR-0027, 2026-08-18): `package.json:15`; `scripts/incus-enrol.ts:17-31,94-101,114-180`; `packages/infra/modules/incus-trust/index.ts:224-266`; `docs/adr/0027-a-trust-token-is-an-act-not-machine-state.md:3,21-24`; `vendor/zbc/src/types.ts:13-20`, no `actions`. Production: ec5c499d (2026-08-19) quotes it refusing to reissue the enrolled cedarpad's token, and `LEARNINGS.md:381-396` records the enrolment of agent-lab against the daemon, 2026-08-23.
- **main at a38b837** (`engine/` and `commands/` under `packages/cli/src/`; `types.ts`, `define-module.ts` under `packages/cli/templates/infra/src/`; modules under `packages/cli/templates/infra/modules/`):
  - `types.ts:8,17,33-42,98-102,153-164,255-257,263-296`; `define-module.ts:19`
  - `engine/actions.ts:73-76,88-93,109-116,153`
  - `commands/run.ts:20-49`; `commands/run.test.ts:196`; `commands/secret.ts:327-335`
  - `d1/index.ts:99-116`; `cloudflare/index.ts:654-661,754-798`; `cloudflare-token/index.ts:292-317`; `cloudflare-zone/index.ts:746`
  - no module declares `actions`: the only `actions:` keys under modules are routing-rule fields, `cloudflare-email/index.ts:100,399,425,488`
  - `docs/adr/0017-a-third-verb-and-a-value-typed-imports-edge.md:75-76,94-99,147-149,155-158`
