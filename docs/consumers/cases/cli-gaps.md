# cli-gaps: product

**Consumers:** agent-lab, cedarpad, ceo, claude-mitm-proxy, croft, crux, employee-hr, foothill-metabolic, games, leeandco, lofi, lov, parley, qom, radiolo, railmid, splown, web, youbuzz, and zbc's own repo; frozen at 2026-10-19: foundry  ·  **Deployed in production by:** none is an instance. Applied: agent-lab's reader, cedarpad's deploy script, the CI workflows of ceo, foothill-metabolic and youbuzz. The rest are operator scripts, runbooks and test-only stand-ins.

None of these is a module. The largest need of the last run, secrets in a
command's environment, is closed. One new defect is silent and cheap to fix.

## 1. `zbc apply <env> a b` applies only `a`

Two consumers met it. games' README warns its operators that "any instance
named after the first is ignored". radiolo's rollout runbook runs the command
with two token instances and expects both to be created; a later step imports
the skipped one, so no harm followed.

`apply` declares one `instance` positional (`commands/apply.ts:21-25`) and
never looks at the rest. `--only a,b` is the working form, and the same file
already refuses an empty `--only` and a positional beside it (`:69-80`).
Tested on main's argument table: the second name is dropped with no message.
`destroy` and `run` declare their arguments the same way
(`commands/destroy.ts:12-23`, `run.ts:22-39`; read, not run).

**Upstream:** refuse the extra name, or accept several. Open: which.

## 2. Secrets for scripts: what `secret exec` leaves

`zbc secret exec <env> [--only A,B] -- <command>` (#320) decrypts once and
passes named keys to a child. No consumer has taken it yet: it is new in
0.36.0. It would replace cedarpad's `sops exec-env` calls, agent-lab's four
serial reads, leeandco's wrapper, and the exports in crux's and splown's
runbooks. Left:

- **A child's environment from a file that is no environment's.** `exec`
  resolves an environment directory only (`commands/secret.ts:496-506`).
  claude-mitm-proxy runs three package scripts through `sops exec-env` on its
  root file. For a single value `zbc secret open <file> --extract` (#303)
  serves, and would cover ceo's three `secrets/*.yaml` files and employee-hr's
  app file; neither has taken it.
- **The vendored `space` still calls `sops`.** Its inbox script shells
  `sops -d` (`templates/apps/space/packages/inbox/scripts/inbox.ts:38-40`),
  which cannot open a file only the Key Broker can. leeandco wrote a wrapper
  that reads two values with `secret get` and starts the vendored script.
- **An age key kept alive for scripts.** cedarpad, claude-mitm-proxy and
  railmid set a Key Broker, and scripts beside it still need the machine's age
  key, because they call `sops`.
- **The project's recipients.** agent-lab encrypts its own files to the
  recipients in `.sops.yaml` and parses that file itself; adding the broker's
  key in another YAML style broke it for a week. No command lists recipients or
  encrypts an arbitrary file (`commands/secret.ts:924-933`). One consumer.

Storing a value is
[engine-credential-lifecycle](./engine-credential-lifecycle.md)'s; a D1 token
minted for one command is [d1](./d1.md)'s.

## 3. Reading what an apply produced

- **Outputs without applying.** They exist only during an apply, and no command
  reads them (`src/index.ts:20-29`). foothill-metabolic's backfill script takes
  a database URL and a hand-minted token from the shell; `secret exec` hands
  over what the secrets file holds, not outputs. The credential itself is
  [turso](./turso.md)'s.
- **The deployed URL.** `apply --json` answers it and main's preview template
  uses it (`templates/workflows/preview.yml:43`). foothill-metabolic and youbuzz
  still take the URL from the log by regex. youbuzz cannot change: its own CLI
  has no `--json`. For a Worker on a custom domain the URL stays empty in both
  forms ([cloudflare](./cloudflare.md)).

## 4. A local stand-in for what an environment provisions

Six built one, all for tests or local work: cedarpad, foothill-metabolic,
games, railmid, splown and web.

- **Where they agree:** the local database is built from the remote one's
  schema, and nothing reads a credential or touches a provider.
- **Where they differ:** `turso dev` over a file (foothill-metabolic) or
  wrangler's `--local` D1 (the others); wrangler's migrations folder (cedarpad,
  railmid, splown, web), one schema file (games) or a seed script
  (foothill-metabolic); state per worktree (cedarpad, foothill-metabolic,
  railmid) or a fixed or per-run folder; the deployed config as is, or a generated copy
  (cedarpad).

Main has no hook on a module and no command
(`templates/infra/src/types.ts:280-296`, `src/index.ts:20-29`); turso has no
local option (`turso/index.ts:94-105`) and d1 migrates only `--remote`
(`d1/index.ts:200`). Open, as before: each already works on the provider's own
tool, so the gain is one habit, not a missing ability.

## 5. Selective deploys

Two consumers and zbc choose instances from changed files; youbuzz shows the
cost of not doing so: a commit that only changed secret recipients migrated and
redeployed its production.

- **The map:** hand-written path filters (ceo, five jobs; foothill-metabolic,
  one) or derived from each instance's file, module and `workdir` (zbc).
- **An unmapped path:** no deploy (both consumers), or everything (zbc's
  "fail toward ALL").

zbc's script hardcodes its own layout (`scripts/affected-instances.ts:45-55,
160-169`), `zbc list --json` carries no `workdir` (`commands/list.ts:11-22,
71-79`), and the scaffolded workflow applies the whole environment on every
push (`templates/workflows/production.yml:3-5, 30`). **Upstream:** a
`zbc affected <env> <file>...` over the consumer's layout. Open: whether the
template should deploy on push at all.

## 6. Telling an existing repo

`zbc update` writes neither the scaffolded `CLAUDE.md` nor the workflows, and
does not say they are behind (`commands/update.ts:174-247`; `README.md:438-441`).

- croft, lofi and lov are still told to add `inbox`, a template since removed.
- lofi's checked-in deploy workflow predates the Key Broker's `id-token`
  permission and, read against the CLI, could not deploy its present config. It
  has never run.
- Main's own scaffold names `secret get` and not `secret exec`
  (`templates/CLAUDE.md:27`); only the plugin does
  (`plugin/skills/zbc/SKILL.md:159-161`).
- **`bunx`, never `bunx --bun`:** wrangler can exit 0 without deploying. The
  module catches it, but the rule is in no document a consumer reads. crux,
  railmid, games and claude-mitm-proxy each wrote it down.

## Closed since the last run

- **#320**, `zbc secret exec`. Taken by none.
- **#303**, `zbc secret open` for any sops file. Taken by none.
- `zbc secret get`, one adopter last run, now also leeandco, qom, radiolo,
  railmid (runbook) and splown.
- agent-lab's random failure of parallel reads: its own finding is a race in
  `bunx`'s install cache; it reads one at a time since 2026-12-13.
- A key-prefix filter: its one user, claude-mitm-proxy, deleted it.

## Evidence

Main is d450030. Main paths are under `packages/cli/` (`commands/` in `src/`;
modules in `templates/infra/modules/`); `README.md` and `scripts/` are the repo
root's. Consumer paths are relative to each checkout.

**Only the first name**

- games `README.md:183-186`; radiolo `docs/runbooks/first-rollout-admin.md:68,
  71`.

**Secrets for scripts**

- agent-lab: `tools/data/cli.ts:25-48` (four keys in series, the reason at
  `:30`, the pin at `:37`), `:50-58` (recipients). Applied: every `bun data`
  call.
- cedarpad: `packages/canvas/scripts/deploy.sh:130`,
  `census-unmigratable.sh:57, 69-74` (`sops exec-env` runs one `/bin/sh -c`
  string), `deploy-sandbox.sh:125`; `packages/infra/environments/production/canvas.ts:20, 36`.
- ceo: `scripts/lib/sops.ts:8-12` (the wrapper);
  `packages/data/scripts/lake-secrets.sh:22-30`; `packages/seo/bin/croft:8-9`;
  `packages/recon/scripts/deploy.sh:56, 85`;
  `packages/studio/scripts/infra.ts:36`; `packages/sandboxes/src/config.ts:76`.
- claude-mitm-proxy: `package.json:12-13, 20` (`exec-env`);
  `scripts/install-proxy.sh:104`; `scripts/fleet.ts:134-146`.
- crux: `docs/runbooks/rebuild-production-database.md:54`,
  `scripts/rebuild-production-db.ts:91-99`,
  `.claude/agents/crux-product.md:134-135`.
- employee-hr: `apps/leave-guide/sources/bin/secrets.sh:20-28`,
  `apps/leave-guide/scripts/read-source.ts:209-216`.
- foothill-metabolic: `scripts/check-orphan-previews.sh:24-25`;
  `.claude/commands/foothill-synthesis.md:11`.
- games: `scripts/roadkill-audio.ts:6-7`, `scripts/roundshot-audio.ts:6`.
- leeandco: `packages/infra/scripts/inbox.ts:7-10, 27-38`.
- parley: `CLAUDE.md:79-80`. railmid: `packages/infra/scripts/posthog.sh:15-17`.
- splown: `docs/backups.md:20` (exports one value read with `secret get`).
- `secret get` adopters: radiolo `packages/admin/scripts/api.ts:26-31`; qom
  `packages/infra/scripts/with-client-d1-token.ts:69-76`; railmid
  `docs/runbooks/admin-tokens.md:69-70`.

**Outputs**

- foothill-metabolic:
  `packages/foothill-metabolic/scripts/backfill-rmr.ts:6-16`;
  `.github/workflows/preview.yml:57-66`.
- youbuzz: `.github/workflows/preview.yml:37-41`. Applied (CI, 2026-11-10).
- crux: `.claude/agents/crux-release.md:84-86`.

**Local stand-ins**

- cedarpad: `packages/canvas/scripts/with-worktree-db.sh:5-16`,
  `wrangler-local.ts:1-5`; `packages/canvas/server/dev-worker-config.ts:1-5`.
- foothill-metabolic: `scripts/with-worktree-db.sh:18-20`;
  `.github/workflows/e2e.yml:30-35` (red since August, not for the database).
- games: `scripts/online/lib.mjs:457-489`.
- railmid: `apps/server/package.json:7-10`; `.fredrin/setup.sh:30-32`.
- splown: `scripts/dev.ts:13, 24-29`.
- web: `apps/web/scripts/smoke.ts:1-21`; `.github/workflows/ci.yml:141-142`.

**Selective deploys and telling a repo**

- ceo: `.github/workflows/production.yml:28-36` (the trade-off, and 346 runs in
  twenty days), `:72-92`, `:138, 167, 197, 226, 256`. Applied (CI).
- foothill-metabolic: `.github/workflows/production.yml:8-10, 33`. Applied (CI).
- youbuzz: `.github/workflows/production.yml:3-5, 31`. Applied (CI, 2026-11-10).
- zbc: `scripts/affected-instances.ts:11-17`.
- The removed template: croft `CLAUDE.md:28`, lofi `CLAUDE.md:18`, lov
  `CLAUDE.md:38`. lofi's workflow: `.github/workflows/production.yml:13-15,
  25-28`.
- `--bun`: crux `README.md:356`; railmid `README.md:2861-2866`; games
  `scripts/release.mjs:31-32`; claude-mitm-proxy
  `docs/adr/0008-fleet-control-plane-relays-sealed-tokens.md:47`.
- A bare `wrangler deploy` script nothing calls: crux
  `apps/cloud/package.json:8`, railmid `apps/server/package.json:11`.
- foundry (frozen) also read secrets with `sops` for its scripts.
