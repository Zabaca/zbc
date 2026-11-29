# cloudflare — upgrade

**Consumers:** cedarpad, ceo, crux, employee-hr, foothill-metabolic, games, leeandco, lofi, qom, radiolo, railmid, stiqr, varnick-app (13)  ·  **Declared in production by:** all thirteen  ·  **Applied, by their own record:** ceo, foothill-metabolic (CI), games, leeandco, stiqr; lofi unapplied

Owned elsewhere: the Access, zone-setting, R2 and D1 keys of ceo's fork ([cloudflare-access](./cloudflare-access.md), [cloudflare-zone](./cloudflare-zone.md), [r2](./r2.md), [d1](./d1.md)); web's merged-first migration guard ([d1](./d1.md)); railmid's detach of undeclared custom domains ([engine-undeclared-state](./engine-undeclared-state.md)); leeandco's rollback from a stale checkout ([engine-apply-scope](./engine-apply-scope.md)).

## What they needed

`zbc apply` ends when wrangler prints `Deployed … triggers`. Around that line consumers built a check that the Worker serves what was just shipped, a guarantee that the build is a known commit, and tests holding `wrangler.jsonc` and the instance files to each other.

## The interface, from 13 consumers

### 1. Read-back after apply: 7 implementations

| | Stamped into the artifact | Read at | Then |
|---|---|---|---|
| cedarpad | commit and version, files in the image | `/api/buildrev` | 60 polls, 5 s apart; skipped while the default workspace is self-hosted |
| ceo | commit | `/api/runner/buildrev`, with a bearer token | Worker and container agree on consecutive checks; a second poll waits on the container rollout |
| crux | package version | `/health` | tag only on a match |
| games | commit, by `deployIdVar` | `/api/health` | 180 s, then a production smoke, retried once after 20 s |
| leeandco | commit, a `workerVars` literal | `/api/version` | compared by hand in the deploy skill |
| railmid | a `VERSION` constant | `/health` | tag only on a match |
| stiqr | bundle filename | the served page | sampled by hand until 12 of 12 agree |

None shares code with another. They agree: stamp the artifact, poll until a path names the stamp, tag or proceed only then. The first answer is often the old version (crux's first poll after 0.3.0 answered 0.2.0; games and stiqr record the edge serving old and new for a while). They disagree on the stamp, the timeout, and what follows.

### 2. Building the commit: 2 implementations

cedarpad refuses a HEAD that is not an ancestor of `origin/main` and a dirty tree (each with an override), then builds from a `git worktree` snapshot. games releases only from a clean worktree detached at the release commit, refuses git-ignored files its build would copy and a tree its checks dirtied, and deletes `GITHUB_SHA` from the child env because the module prefers it to HEAD.

### 3. Hostnames, and the config checked against the instances

| Hostname declared as | Consumers |
|---|---|
| `custom_domain` in `wrangler.jsonc` | cedarpad, crux, employee-hr, lofi, railmid, stiqr |
| plain route in `wrangler.jsonc`, record elsewhere | leeandco, qom, radiolo (a placeholder `A` record in its zone instance), varnick-app |
| instance `routes` | games |

Main's stance is a route in the instance, never a custom domain; for a `custom_domain` Worker it prints "URL not parsed" and emits an empty `deployUrl` (crux). foothill-metabolic keeps routes only in `env.production` after a preview deploy took the production domain.

Five consumers pin `wrangler.jsonc` to the instance files in their own tests: leeandco, qom, railmid, radiolo, employee-hr. They hold that zbc-filled values are absent or empty in the file (Access vars, the D1 id), that routes are written out with no wildcard, that each hostname has a record in the zone instance, and that no `vars` key is also a secret (leeandco; Cloudflare answers 10053 after the deploy). railmid drives the module's own JSONC and binding functions, exported in its fork, since that round trip otherwise first runs in production.

### 4. A var holding the deploy's own URL: 2, independent

cedarpad hand-sets two origin vars in `env.preview` after the first deploy; foothill-metabolic leaves its site-URL var unset, so preview links point at production.

### 5. Where one consumer went

ceo: `wranglerConfig`, a named config file passed as `--config` (7 instances); a deploy confirmation for a Worker with no address (no instance now); `classHome`, a guard on a Durable Object class moving between Workers (unused, kept). leeandco: build env prefixed onto `build.command`. cedarpad: a `credsStore`-free `DOCKER_CONFIG` for headless image builds. games: an account-wide rate-limit namespace id tracked in a comment.

## What it takes upstream

Bare line numbers are `packages/cli/templates/infra/modules/cloudflare/index.ts` on main.

1. **Patch the built config.** `bindings` patches a copy of the source config and deploys it with `--config` (`:697-713`, `:720`). web and crux deploy through a build-written redirect (`.wrangler/deploy/config.json`) and neither has tried `bindings`, so whether the patched id reaches the built config is untested. ceo's `wranglerConfig` comment warns off Vite-built Workers for that reason.
2. **Build env.** `build` is `{ command, cwd }` (`:135-138`). leeandco prefixes `PUBLIC_*` vars and cedarpad a load-bearing `CLOUDFLARE_ENV=preview`; main never passes `wranglerEnv` to the build (`:660`) and prints wrangler's output only on failure (`:69-87`).
3. **Check the package before the build.** Main reads the config only when `bindings` are set (`:698`), refuses an undeclared binding (`:447-449`) and overwrites a filled-in field (`:450`). A wildcard route is accepted, skipped only for `deployUrl` (`:149-155`). The file's rules are prose (`:607-626`; `packages/cli/plugin/skills/zbc/wiring.md:66-76`).
4. **Export an offline plan**: resolved bindings, generated config, argv. Main exports only `routeUrl` and the module (`:149`, `:454`); `createTestContext` runs a real `apply`, which shells wrangler.
5. **Feed the cross-instance checks.** `cloudflare-zone` outputs undeclared records, not declared ones (`cloudflare-zone/index.ts:738-752`).
6. **Prove the deploy.** `apply` returns with no fetch (`:800`); the resolved id is not an output (`:628-637`), so not in `apply --json`; the module has no `ready` or `actions`, and `ready` gates only an imports edge. A poll of `deployUrl` finds nothing on a custom-domain Worker (`:750-752`) and proves the Worker, not its container (`:553-583`). An action, `zbc run <env> <instance> verify`, is the other shape ([engine-verbs](./engine-verbs.md)).
7. **Build the commit.** Main builds in the checkout (`:655-661`), labels a dirty tree `-dirty-` (`:119-132`) and takes `GITHUB_SHA` first (`:102-103`).
8. **Docker.** Main says only that Docker must run (`:27-30`).
9. **A named config file.** Main looks for `wrangler.jsonc` or `wrangler.json` only (`:699-701`). A Worker with no address fails the `Deployed … triggers` check (`:738-743`).
10. **The deploy's own URL as a var.** Vars are resolved before the deploy (`:670-672`); `deployUrl` exists after it (`:751`).

**Left open:** item 1 is traced, not run; whether main should delete a secret dropped from `workerSecrets`, since it only puts (`:758-798`); whether a rate-limit namespace needs provisioning at all (games).

**Closed since the last run:** nothing; the module is byte-identical. Gaps closed earlier that older copies still carry (secret targeting by `--name`, `{ name, secret }`, `workerVars`, the `workerName` output, `bindings`, `deployIdVar`) are in [distribution-drift](./distribution-drift.md).

## Evidence

Consumer paths are under `.consumer-survey/repos/<id>/`; main is `a38b837`.

- **cedarpad**: `packages/canvas/scripts/deploy.sh:57-70` (ancestor of `origin/main`), `:78-82` (dirty tree), `:90` (snapshot), `:113-118` (stamp, Docker config), `:141-142` (apply), `:153-157` (poll skipped), `:162-167` (poll); `packages/canvas/wrangler.jsonc:14-17`, `:52`; `packages/www/wrangler.jsonc:17-18`; `packages/infra/environments/preview/canvas.ts:15-28`; `preview/www.ts:10-14`, `:23`.
- **ceo** (fork; 28 production instances import it): `packages/infra/modules/cloudflare/index.ts:69-76` (address-less confirmation), `:111`, `:336-340` (`wranglerConfig`, not for Vite builds), `:347-351` (`classHome`); `packages/infra/environments/production/infra-interface.ts:35`, `studio-server.ts:23` and five more; `.github/workflows/production.yml:113`, `:137`, `:162`, `:186`; `packages/recon/scripts/deploy.sh:126-168`; `packages/recon/scripts/wait-rollout.ts:16`, `:128-146`.
- **crux**: `.claude/skills/release/SKILL.md:251`, `:276-286`; `.claude/agents/crux-release.md:62`, `:84-88`; `apps/cloud/wrangler.jsonc:37-42`; `packages/infra/modules/cloudflare/index.ts:471-473`; `packages/infra/environments/production/cloud.ts:13-22` (the redirect).
- **employee-hr**: `apps/leave-guide/wrangler.jsonc:20-24`, `:38`, `:44`; `packages/infra/test/d1-access.test.ts:204`, `:230-235`.
- **foothill-metabolic** (fork of `e83bf83`): `packages/infra/modules/cloudflare/index.ts:190-197`; `packages/infra/environments/preview/foothill-metabolic-cf.ts:26-37`; `packages/foothill-metabolic/wrangler.jsonc:27-39`; `.github/workflows/production.yml:33`.
- **games**: `scripts/release.mjs:8-10`, `:33-35`, `:55-61`, `:118-149`, `:389-392`, `:406-408`, `:416-430`, `:507-514` (no automatic rollback); `packages/infra/environments/production/games.ts:24`, `:29`; `packages/marketplace/wrangler.jsonc:85-88`.
- **leeandco**: `packages/infra/environments/production/leeandco.ts:114-137`, `:217`; `.claude/skills/deploy-leeandco/SKILL.md:112-124`; `packages/infra/tests/production-instances.test.ts:637-654`, `:683-719`, `:1179-1192`.
- **lofi** (unapplied): `wrangler.jsonc:9-12`; `packages/infra/environments/production/lofi-deploy-token.ts:22`.
- **qom**: `packages/infra/tests/qom-site.test.ts:106-107`, `:139`, `:147-157`, `:173-177`; `tests/qualityom-email.test.ts:55`; `packages/qom/wrangler.jsonc:78-80`.
- **radiolo**: `packages/infra/environments/production/zone.ts:41-48`; `packages/admin/wrangler.jsonc:13-19`; `packages/infra/tests/admin.test.ts:34-41`.
- **railmid**: `vendor/zbc/modules/cloudflare/index.ts:204`, `:263`, `:286`, `:326`, `:366`, `:415`, `:460`, `:486`; `packages/infra/test/tapes.ts:8-13`, `:53-54`; `.github/workflows/ci.yml:303-308`; `.claude/skills/release/SKILL.md:321-327`; `apps/server/wrangler.jsonc:56-57`.
- **stiqr**: `docs/runbooks/dns-cutover-stiqr.md:32-34`; `apps/frontend/wrangler.jsonc:13-16`.
- **varnick-app**: `site/wrangler.jsonc:5-9`.
- **Linked, not counted:** web `apps/web/wrangler.jsonc:6-10` and `docs/adr/adr-006-ssr-adapter-for-the-client-portal.md:89-93` (the redirect), `apps/web/wrangler.jsonc:38-39` (custom domains); croft `packages/infra/environments/production/site.ts:20` and claude-mitm-proxy `production/fleet.ts:34` (instance `routes`).
- **main**: `ready` is declared by `cloudflare-token/index.ts:332`, `d1/index.ts:401` and `gcp-service-account/index.ts:273` only; `packages/cli/src/engine/readiness.ts:113`; `cloudflare/index.ts` has no `fetch(`, `CLOUDFLARE_ENV` or `DOCKER_CONFIG`.
