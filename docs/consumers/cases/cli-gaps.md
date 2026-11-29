# cli-gaps — product

**Consumers:** agent-lab, cedarpad, ceo, claude-mitm-proxy, crux, foothill-metabolic, games, radiolo, railmid, web, foundry (frozen at 2026-10-19), and zbc's own repo  ·  **Deployed in production by:** none is an instance. Applied: agent-lab's reader, ceo's and foothill-metabolic's workflows. Scripts against production: cedarpad, ceo, claude-mitm-proxy, foothill-metabolic, games, radiolo, foundry. Test-only: the stand-ins.

## What they needed

None is a module. Secrets for operator commands, a local stand-in, selective
deploys, and to hear of the commands that already exist; one section each.

## 1. Secrets for operator commands

Scripts want decrypted values in a child's environment, usually several at
once. Six still call `sops` for it: ceo (a wrapper and more than a dozen
direct sites), cedarpad, claude-mitm-proxy, foothill-metabolic, games and
radiolo; so did foundry (frozen). Linked: crux's and
railmid's reads ([engine-verbs](./engine-verbs.md)); the D1 token wrapper
leeandco, qom and radiolo share ([d1](./d1.md)); employee-hr's wrapper over a
second sops file
([engine-credential-lifecycle](./engine-credential-lifecycle.md)).

### The interface, from seven implementations

- **Where they agree:** named keys, read at the moment of use.
- **How many keys:** one (most); four (agent-lab); the whole file through
  `sops exec-env` (cedarpad, claude-mitm-proxy); every key matching a prefix
  (claude-mitm-proxy only).
- **Which file:** an environment's `secrets.yaml` (most); a root-level file
  of the product's own runtime tokens (claude-mitm-proxy); three
  `secrets/*.yaml` files CI's key cannot open (ceo; why is
  [engine-credential-lifecycle](./engine-credential-lifecycle.md)'s).

`zbc secret get` (`commands/secret.ts:304-354`) covers a single key from an
environment. Not several: agent-lab, its one adopter, runs four in parallel,
each decrypting the whole file (`secret.ts:337-338`), and recorded one failing
at random on three runs. Nor a child's environment: `sops exec-env` takes one
`/bin/sh -c` string, in which cedarpad's multi-line loop failed for every item
with no error. An ADR-0017 action receives the secrets
(`engine/actions.ts:146-155`) but belongs to a module, and these scripts
belong to an application.

### What it takes upstream

`zbc secret exec <env> <KEY>[,<KEY>…] -- <command> [args…]` beside `get`
(`secret.ts:490-495` lists `request`, `get`, `list`, `edit`): decrypt once
(`engine/secrets.ts:4-33`), apply `resolveSecret`'s missing and blank rules to
each key (`templates/infra/src/context.ts:28-49`), spawn from argv, pass only
the named keys, print nothing, return the child's exit code.

Open:

- named keys only, or also the whole file and a key prefix;
- files outside `packages/infra/environments/`, which no subcommand reads
  (`secret.ts:337, 370`; `engine/secrets.ts:5`) and `get` refuses by checking
  the environment list (`secret.ts:330-335`);
- agent-lab's parallel failure, undiagnosed, which may be `bunx` and not zbc;
- a module-minted credential delivered the same way, and an instance's
  outputs read without applying it: [turso](./turso.md).

## 2. A local stand-in for what an environment provisions

Five built one, all for tests or local dev: foothill-metabolic, cedarpad, web,
games and railmid.

### The interface, from five implementations

- **Where they agree:** the local database is built from the remote one's
  schema; nothing reads a credential or touches a provider.
- **Provider:** `turso dev` over a project file (foothill-metabolic);
  wrangler's `--local` D1 (the other four).
- **Schema source:** wrangler's migrations directory (railmid, web, cedarpad);
  a schema file and seed SQL through `d1 execute --local` (games); the turso
  instance's `migrationsDir` through a seed script (foothill-metabolic).
- **The Worker's config:** used as is, with a placeholder `database_id` and
  local D1 keyed by name (games, railmid); used as is with the id pasted in
  (web); a generated copy without routes, crons or containers (cedarpad).
- **Isolation:** per worktree (foothill-metabolic, cedarpad, railmid) or per
  run (web, games), with hand-written ports, state directories and reaping.

### What it takes upstream

A module carries `apply`, `destroy`, `ready`, `actions` and `secretOutputs`
(`templates/infra/src/types.ts:245-261`), the CLI has no local command (`src/index.ts:19-28`), environments are bare strings
(`utils/load-config.ts:3-6`), and turso has no local option
(`turso/index.ts:94-105`).

The change would be a module hook that starts a stand-in and returns outputs
shaped like the real ones, and a verb such as `zbc dev <env> -- <command>`. For turso:
`turso dev` plus the migrator `apply` already runs (`turso/index.ts:172-193`).
For D1: the reverse of the cloudflare module's generated-config patch
(`cloudflare/index.ts:692-713`), and a local replay of `migrationsDir`, which
d1 has held since #193 (`d1/index.ts:267`) and hands only to `wrangler d1
migrations apply --remote` (`d1/index.ts:250, 325-340`).

Open: each already works on the provider's own local tool.

## 3. Selective deploys

### The interface, from three implementations

ceo's `dorny/paths-filter` jobs (stated cause: 346 runs in 20 days, nearly
all for unrelated merges), foothill-metabolic's path-filtered workflow
applying one instance by name, and zbc's own `scripts/affected-instances.ts`.

- **Where they agree:** target with the positional argument or `--only`
  (`commands/apply.ts:21-30`).
- **The map:** hand-written globs (ceo, foothill-metabolic), or derived from
  each instance's file, module directory and `workdir` (zbc).
- **An unmapped path:** no deploy (ceo: four filtered jobs, with thirty
  instance files headed "Deploy just this instance"; foothill-metabolic: one
  of five), or "fail toward ALL" (zbc). Instances CI is meant never to apply
  are [engine-apply-scope](./engine-apply-scope.md)'s.
- **Dependents:** only zbc's redeploys an instance's importers.

### What it takes upstream

The script hardcodes zbc's layout (`scripts/affected-instances.ts:45-55,
162`), and `zbc list --json` carries no config to read a `workdir` from
(`commands/list.ts:64-72`). Upstream: `zbc affected <env> <file>…`, printing
names or `ALL` from the consumer's layout. The scaffolded production workflow applies the whole
environment on every push (`templates/workflows/production.yml:3-5, 28`),
which zbc's own production has left (`README.md:260`). Open: whether the
template should deploy on push at all.

## 4. Hearing of `secret get` and `apply --json`

`secret get` has one adopter, agent-lab; `apply --json` has none. games,
radiolo and foothill-metabolic read with `sops` on CLIs that have the
command. radiolo is told twice, by its scaffolded `CLAUDE.md` and by the zbc
plugin its settings enable, and wrote three `sops` reads. foothill-metabolic's
preview workflow, a copy of an older template, still greps the apply log for
the deployed URL on every pull request.

### What it takes upstream

`zbc init` writes `CLAUDE.md` (`templates/CLAUDE.md:24-27`) and the workflows
once, and `zbc update` writes neither; workflows "need a re-scaffold or manual
patch" (`README.md:333`). Since #215 the plugin entry
(`templates/claude/settings.json:16-18`) is written unasked only for a
greenfield project at the repo top level (`commands/init.ts:254-270`). The
smallest change is `zbc update` reporting a workflow or settings file behind
the template, as it reports foreign files in the prefix
(`commands/update.ts:183-185`). Open: whether reaching existing repos is zbc's
job, and what telling achieves, given radiolo. Pins are
[distribution-drift](./distribution-drift.md)'s.

## Also open

- **`bunx`, never `bunx --bun`.** The cloudflare module fails wrangler's
  exit-0 no-deploy (`cloudflare/index.ts:61-65, 735-743`), but the plugin
  (`plugin/skills/zbc/cli.md:3`) and the scaffolded `CLAUDE.md` do not say
  so; crux, railmid, games and claude-mitm-proxy each restate the rule.
- **A second deploy path.** crux and railmid keep a bare `wrangler deploy`
  package script nothing calls; reading back what serves is
  [cloudflare](./cloudflare.md)'s.
- **State capture.** ceo's `obs/capture.ts` is still the only tool writing an
  instance file from live state
  ([single-consumer-modules](./single-consumer-modules.md)).
- **What a provider holds:**
  [engine-undeclared-state](./engine-undeclared-state.md).

## Closed

- Since the last run: none whole; partly by #193, d1 `migrationsDir`.

## Evidence

Main paths are under `packages/cli/` (`commands/`, `engine/` and `utils/` in
`src/`; modules in `templates/infra/modules/`); `README.md` and `scripts/` are
the repo root's. Consumer paths are relative to each checkout.

**Secrets for operator commands**

- agent-lab: `tools/data/cli.ts:25-44` (four keys, `Promise.all`,
  `@zabaca/zbc@0.23.0` inline at `:33`);
  `experiments/2026-10-17-croft-duckdb2-quack/README.md:163-164` (the random
  failure). Applied: the path every `bun data` call takes.
- cedarpad: `packages/canvas/scripts/census-unmigratable.sh:57, 69-74` (the
  `/bin/sh -c` failure, "Silent, and it reads as a clean census"),
  `deploy.sh:130`, `deploy-sandbox.sh:117`, `page-census.ts:13, 29`,
  `base-component-census.ts:17, 34`, `repair-note-font-size.ts:26, 45`;
  `packages/infra/environments/production/canvas.ts:20-34` (the keys kept for
  operator scripts).
- ceo: `scripts/lib/sops.ts:8-12` (the wrapper); `packages/seo/bin/croft:8-9`;
  `packages/mail/scripts/apply-stalwart-plan.sh:24`,
  `check-admin-password.sh:18-19`, `store-tunnel-token.sh:15`;
  `packages/recon/scripts/deploy.sh:56, 85`, `local-runner.ts:49`;
  `packages/leads/leads.ts:104`. Outside an environment:
  `packages/seo/scripts/lake-secrets.sh:10` reading `secrets/mac-only.yaml`;
  creation rules at `.sops.yaml:21, 29, 43`.
- claude-mitm-proxy: `scripts/install-proxy.sh:108` (root file, key chosen by
  flag), `:112` (production's file); `scripts/fleet.ts:98-99` (one key),
  `:104` (whole root file, then a prefix filter), `:167, 395, 558`;
  `package.json:12-13, 20` (`sops exec-env` over the root file).
- foothill-metabolic: `scripts/check-orphan-previews.sh:24-25` (preview's
  file, two keys, decrypted twice); `.claude/commands/foothill-synthesis.md:11`.
- games: `scripts/roadkill-audio.ts:6-7, 381-382` and
  `scripts/roundshot-audio.ts:6-7` (the `sops` line is each header's usage
  comment; the script reads the variable); CLI 0.22.0 at
  `scripts/release.mjs:33`.
- radiolo: `packages/admin/scripts/api.ts:21-26`;
  `packages/infra/scripts/capture-admin-access-token.ts:117`; `CLAUDE.md:28`
  and `.claude/settings.json:17` (told of `secret get`).
- foundry (frozen at 2026-10-19):
  `packages/infra/environments/ryzen-9-live-access-applications.test.ts:184-192`,
  registered at `machine-asserted.test.ts:83-85`; `LEARNINGS.md:271-296` (a
  root token printed into a transcript, the source of its never-print rule);
  CLI pin at `package.json:33`.

**Local stand-ins**

- foothill-metabolic: `scripts/with-worktree-db.sh:9, 19, 45-57, 83-104`;
  `packages/foothill-metabolic/scripts/seed-dev.ts`;
  `packages/infra/environments/production/turso.ts:8`;
  `.github/workflows/e2e.yml:30-35`; `package.json:7-9`.
- cedarpad: `packages/canvas/scripts/with-worktree-db.sh:6-16, 30`;
  `packages/canvas/scripts/wrangler-local.ts:1-4, 43-54`;
  `packages/canvas/server/dev-worker-config.ts:1-4, 55-71`.
- web: `apps/web/scripts/smoke.ts:1-21, 161`; `apps/web/package.json:13, 22`;
  `.github/workflows/ci.yml:141-142`; `apps/web/wrangler.jsonc:79, 105-107`.
- games: `scripts/online/lib.mjs:444-496` (`wranglerDev`, `d1 execute
  --local` at `:480, 489`);
  `packages/marketplace/wrangler.jsonc:17, 105`.
- railmid: `apps/server/package.json:7-10`; `.fredrin/setup.sh:30-32`;
  `.github/workflows/ci.yml:444`; `apps/server/wrangler.jsonc:104, 114`.

**Selective deploys**

- ceo: `.github/workflows/production.yml:6-10, 25-26, 72-93, 113, 137, 162,
  186`; "Deploy just this instance" in thirty files under
  `packages/infra/environments/production/`, e.g. `campkit.ts:16`. Applied
  (CI).
- foothill-metabolic: `.github/workflows/production.yml:8-10, 33`; five
  instance files under `packages/infra/environments/production/`. Applied
  (CI).
- zbc: `scripts/affected-instances.ts:2-12, 45-55, 160-169`;
  `.github/workflows/production.yml:8`;
  `.claude/skills/release/SKILL.md:167`.

**Hearing of the commands**

- foothill-metabolic: `.github/workflows/preview.yml:41-48, 57-60`; main's
  template uses `--json` (`templates/workflows/preview.yml:41`).
- Plugin enabled at `.claude/settings.json:17` in agent-lab, radiolo, lov and
  employee-hr; main's skill names `secret get` at
  `plugin/skills/zbc/SKILL.md:157-158`.

**Also open**

- The `--bun` rule restated: crux `README.md:356`,
  `.claude/skills/release/SKILL.md:251`; railmid `README.md:2861-2864`;
  claude-mitm-proxy `AGENTS.md:33`; games `scripts/release.mjs:31-32`,
  `README.md:187`.
- Second deploy path: crux `apps/cloud/package.json:8`; railmid
  `apps/server/package.json:11`. Both unapplied.
- crux's standing read path: `.claude/agents/crux-product.md:134-135`
  (owner [engine-verbs](./engine-verbs.md)).
- ceo: `packages/infra/modules/obs/capture.ts:1-12`.
