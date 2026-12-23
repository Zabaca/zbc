# engine-verbs: engine

**Consumers:** ceo, crux, railmid, splown, web, and weakly varnick-app; foundry, varnick (frozen at 2026-10-19) (8)  ·  **Deployed in production by:** ceo, whose modules' actions are its documented procedure; crux's, railmid's and web's acts are scripts or runbook steps against production; splown's restore is only rehearsed; varnick's never ran

Actions ([ADR-0017](../../adr/0017-a-third-verb-and-a-value-typed-imports-edge.md)) are in use now. Three built-ins declare them, all to store a credential: `cloudflare-access`, `cloudflare-tunnel`, `cloudflare-stored-token`. ceo declares them in `talos`, `vm-image`, `qemu-vm` and `ovh-dedicated-server`; agent-lab in `stored-token`. The acts below still sit outside zbc, mostly for one reason: an action takes no input.

## What they needed

- **crux** wipes its production D1 and restores one identity row, for schema changes additive DDL cannot express.
- **web** inserts a signing-link row and backfills agreement text in a production database.
- **splown** restores its database and objects from a daily backup: into an empty database only, never overwriting an object, with row counts checked against the manifest. It must run before `zbc apply`, which would create and migrate the database it needs empty.
- **railmid** rotates one Worker secret without a release, and reads back what an apply set (secrets held, a bucket's lifecycle, database rows).
- **ceo** named which step of a Durable Object class move an apply deploys; no instance reads that now.
- **varnick-app** mentions `wrangler rollback` in one sentence. No consumer has built a rollback.
- **foundry** and **varnick** (frozen): a single-use incus trust token; a price-capped domain purchase; a founding-operator mint.

## The interface, where implementations agree

A declared instance is the target, the environment's secrets are the credential, and a person runs it, never CI. The scripts disagree on gate and input:

| | Gate | Input per run |
|---|---|---|
| crux | `--confirm <database name>`, "rather than `--yes`", checked before any token is read | email, name |
| web | none | several values |
| splown | refuses a database that has any table | what to restore, a stamp, a target |
| railmid | none; the order is the procedure (file first, then push) | one secret name |
| ceo, server order | `--yes`, plus OVH's price must equal the declared one to the cent, plus a duplicate-order guard | none |
| varnick, purchase (frozen) | typed `--max-price` | none: flags mirror config |
| foundry (frozen) | refuses when already enrolled or pending | none |

**ceo's order is the new design for a gate:** the approved price sits in the reviewed instance file and the action compares, which gives varnick's cap with no per-run input. It is tested, not proven: the one order here was placed outside the module and adopted. It does not answer crux's case, where the operator names what is about to be lost.

## What it takes upstream

1. **Input per run.** `ActionFn` is `(config, ctx)` (`types.ts:8`) and `zbc run` declares `env`, `instance`, `action` and `--yes` (`commands/run.ts:22-39`). One shape: a zod `args` schema on `ActionDeclaration` (`types.ts:33-42`). web, splown and crux's restore need it; web's engine now has actions, so an old copy is no longer its reason.
2. **The gate.** `--yes` only (`engine/actions.ts:118-123`), chosen in ADR-0017 (`:155-158`). It refuses before config is parsed (`:125`), so it cannot name the target, but after secrets are decrypted (`:175`), so a rehearsal needs a key. Open: let a module ask for a typed value taken from its config?
3. **Revoke.** `cloudflare-stored-token` and `cloudflare-access` have `mint` and `rotate` and nothing that ends the credential (`cloudflare-stored-token/index.ts:295`; `cloudflare-access/index.ts:1652`). ceo's `r2-keys` revokes by exact name on destroy, tries every token, and throws naming any that still work.
4. **`d1`.** No actions; `query()` discards rows (`d1/index.ts:106-124`). Asked for: a read of schema and counts (crux, railmid), a wipe (crux), a restore into an empty database (splown). The last two have one consumer each. Open: should a built-in carry a production wipe?
5. **`cloudflare`.** No action pushes `workerSecrets` alone. railmid only, and since #319 secrets travel with the deploy (`cloudflare/index.ts:1394-1442`).
6. **A credential that lives as long as the act.** An import an action applies is left standing (`engine/actions.ts:71-85`). varnick (frozen) wanted a 15-minute token; throwaway database tokens are [d1](./d1.md)'s.
7. **An app's own act.** Only a module declares actions (`types.ts:290-292`). crux's and web's acts write app tables, so each would wrap or fork `d1`; wrapping is undocumented (`plugin/skills/zbc-module/SKILL.md:161-200`).

A rollback is not on this list: re-applying the earlier commit covers the one sentence that asks for it, and games notes that migrations only go forward.

Residue: no built-in reads `ctx.outputValue`; ADR-0017 (`:147-149`) credits #124 with a change #114 made; `zbc run` needs a `zbc.config.ts` (`commands/run.ts:41-49`), which varnick lacks.

Elsewhere: read-only `plan` and `check` actions standing in for a dry run ([engine-apply-scope](./engine-apply-scope.md)); OAuth consent ([gcp](./gcp.md)); the "declares none" hint ([distribution-drift](./distribution-drift.md)).

## Closed since the last run

- **An action can store what it minted**, #239, with `mint` and `rotate` on Access, #240: ceo, leeandco, radiolo and railmid declare or run them.
- **The environment's name on the context** was decided against in ADR-0023; `ctx.storeSecret` meets the need. agent-lab still restates the environment in config.
- **An old engine without `actions`**: web, railmid and claude-mitm-proxy now have them. crux does not.
- **claude-mitm-proxy** leaves this case: its rotate and revoke verbs now address the product's own admin door, not a zbc instance.

## Evidence

Scripts and runbooks, not forks, so no `nearestRev`.

- **ceo** (2ece5ca): `packages/infra/modules/ovh-dedicated-server/index.ts:420-473` (eight actions, three irreversible), `order.ts:12,116,176`; the adopted order, `packages/infra/environments/ryzen-9/ovh-1-server.ts`; `packages/infra/modules/talos/index.ts:1090-1140`; `vm-image/index.ts:551`; `qemu-vm/index.ts:423`; `packages/infra/modules/r2-keys/index.ts:408-441`; `packages/infra/lib/transfer.ts:35-49`; documented restarts through `zbc run … --yes`, `packages/infra/environments/ryzen-9/README.md:2338,3114`.
- **crux** (5696603; run against production per its runbook, date not shown): `scripts/rebuild-production-db.ts:19-36,91-99,118-131`; `package.json:11-12`; `docs/runbooks/rebuild-production-database.md:126`; `.claude/agents/crux-product.md:134-135`; `packages/infra/src/` has no `actions`.
- **web** (59fc638; the backfill's first remote run was 2026-09-14): `apps/web/scripts/mint-contract-link.ts:125-141`; `apps/web/scripts/backfill-agreement-text.ts:103-125`.
- **splown** (d9669f9; rehearsed locally 2026-12-12): `scripts/restore-backup.ts:1-12,43,50,68,72-90,82,108`; `docs/backups.md:36-46`.
- **railmid** (a78f08e; runbook, no recorded run): `docs/runbooks/admin-tokens.md:115,216-240,261,488`; `docs/runbooks/tapes-bucket.md:104,142-187`; `docs/runbooks/handle-reservations.md:121`.
- **varnick-app** (11cb2f9): `site/README.md:19-20`. **games** (bf2d7f8): `scripts/release.mjs:498-516`.
- **agent-lab** (1dfbb2b): `packages/infra/modules/stored-token/index.ts:209-247`.
- **varnick** (frozen at 2026-10-19; tests only): `packages/infra/modules/client-domain/purchase.ts:3-14,252-322,467-474,518-552`; `client-domain/index.ts:164-172`; the founding operator at `services/varnick-control-plane/README.md:1786-1816`, "Not yet deployed" at `:18-19`.
- **foundry** (frozen at 2026-10-19): `scripts/incus-enrol.ts:17-31,94-101,114-180`; `packages/infra/modules/incus-trust/index.ts:224-266`; `docs/adr/0027-a-trust-token-is-an-act-not-machine-state.md:3,21-24`.
- **main** at d450030. `engine/` and `commands/` are under `packages/cli/src/`, `plugin/` is `packages/cli/plugin/`, `types.ts` is under `packages/cli/templates/infra/src/`, `<module>/index.ts` under `packages/cli/templates/infra/modules/`.
