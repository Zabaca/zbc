# cloudflare: upgrade

**Consumers:** cedarpad, ceo, crux, employee-hr, foothill-metabolic, games, leeandco, lofi, lov, parley, qom, radiolo, railmid, splown, varnick-app, web (16). splown's module is a copy of ceo's: one lineage.  ·  **Declared in production by:** all sixteen  ·  **Applied, by a record or a live answer:** all but parley (its relay answers; which apply put it there is not shown) and radiolo (by inference)

croft and claude-mitm-proxy deploy an unedited Worker and need nothing here. stiqr was shut down on 2026-12-07: history only.

## What they needed

Proof that the Worker serves what was shipped: six live consumers wrote that check; main now has it (#237) and none has taken it. Certainty about which commit was built, which two built around the apply. And a check of the package's wrangler config against the instance files before a deploy, which five do in their own tests.

## Closed since the last run

- Read-back after apply, and the deploy id as an output: `deployCheck`, `deployId` (#237). Taken by none.
- `bindings` reaches a config a build tool wrote, and a build for another environment is refused (#326, #328). Stub-tested only. web and crux need it and have not taken it.
- Undeclared custom domains detached: `pruneCustomDomains` (#247). Taken by railmid; cedarpad has it vendored and still checks by hand; splown's fork lacks it.
- Secrets uploaded with the deploy (#319); a route may name its zone (#323); an undeclared config key is refused, and `zbc list --check` reads every config offline (#318, #250).

## What is still needed, and by whom

Bare line numbers are main's `packages/cli/templates/infra/modules/cloudflare/index.ts`.

**1. Build a known commit** (cedarpad, games; independent). cedarpad refuses a HEAD not on `origin/main` and a dirty tree, each with an override, and builds from a worktree snapshot. games releases only from a clean detached worktree, refuses git-ignored files its build would ship, and unsets `GITHUB_SHA`, which the module prefers to HEAD. Main builds the checkout (`:1287-1293`), takes `GITHUB_SHA` first (`:192-193`) and only labels a dirty tree (`:222`).

**2. Prove a container rollout** (ceo). Its script asks Cloudflare whether the rollout finished, after a 200-second poll called a healthy 310-second one failed, then wants five matching answers in a row, because one rollout read new, new, new, old. Main leaves this to the payload: the checked path must itself ask the container (`:1093-1098`). By ceo's note, the rollouts GET is not in Cloudflare's published spec.

**3. What stands between each consumer and `deployCheck`:**

| | Its own check | Fit |
|---|---|---|
| games | commit at `/api/health`, 180 s, then a smoke with one retry | fits; its engine (0.22.0) is older |
| leeandco | commit at `/api/version`, compared by hand | fits; its `cloudflare` copy is older |
| crux, railmid | package version at `/health`, then tag (the two skills share wording) | a `workerVars` entry named by `deployIdVar` sets the id (`:1311`, `:1536-1538`), so a version can be looked for; read, not run. crux also wants `status: ok` |
| cedarpad | commit **and** version; skipped when the default workspace is self-hosted | one value only |
| ceo | commit from Worker and container | needs item 2 |

There is no check without a deploy: the module declares no action, though `awaitServed` is exported (`:241`).

**4. Refuse when a hand-put Worker secret is missing** (ceo, applied). One secret must not sit in a file CI opens, so it is put once by hand; `heldWorkerSecrets { names, hint }` reads the live secret names before the build and stops with the one-time command. Main's own `key-broker` template asks every installer for the same hand put (`packages/cli/templates/apps/key-broker/README.md:253`), and nothing checks it.

**5. Environment for the build** (leeandco, employee-hr, cedarpad). `build` is `{ command, cwd }` (`:225-228`). The first two prefix `PUBLIC_*` vars onto the command, since Astro inlines them at build time; cedarpad prefixes `CLOUDFLARE_ENV=preview`. Main now refuses the wrong build and names the variable (`:870-874`), but does not set it (`:1292`).

**6. Check the package before the deploy, offline** (leeandco, qom, radiolo, railmid, employee-hr). Their tests hold that zbc-filled values are empty in `wrangler.jsonc`, that routes are written out with no wildcard, that each routed host has a zone record, and that no var is also a secret (Cloudflare answers 10053 after the Worker is live). On main a string route skips every check (`:415`), nothing compares vars with secrets (`:1303-1319`), and `patchBindings` and the JSONC reader are private (`:702`, `:804`). railmid now rehearses the real `apply` against a stub wrangler instead and calls that the better witness: an argument for a plan, not for more exports. `cloudflare-zone` outputs undeclared records, not declared ones (`cloudflare-zone/index.ts:738-757`).

**7. Rate-limit namespace ids** (games, splown, parley). An id is shared by every Worker of the account that names it. Each repo tracks its own in a comment, on one account. games' says no other repo names any; splown (7401 to 7404), the space (7301 on) and parley (8301) now do. Nothing on main reads or allots them.

**8. Smaller, one or two consumers each.**
- A record of which version went live, and when: employee-hr reads `wrangler deployments list` by hand. Main outputs the commit, during the apply only.
- A named config file: ceo (4 instances) and splown, by `wranglerConfig`. Main looks for `wrangler.jsonc` or `wrangler.json` (`:1355-1357`).
- A guard on a Durable Object class moving between Workers: ceo's `classHome`, unused, kept.
- The deploy's own URL as a var: cedarpad and foothill-metabolic previews. Vars resolve at `:1303`, the URL exists at `:1459`.
- A Docker config without `credsStore` for headless builds: cedarpad, ceo. Main says only that Docker must run (`:28-31`).

## Routes or custom domains

Main's documented stance is an instance route plus a zone record, never a custom domain (`packages/cli/plugin/skills/zbc/wiring.md:69-76`). Eleven of the sixteen use `custom_domain` in `wrangler.jsonc`: cedarpad, ceo, crux, employee-hr, foothill-metabolic, lofi, lov, parley, railmid, splown, web. The four with plain routes there have a zone somebody declares record by record (leeandco, qom, radiolo) or an existing record (varnick-app). Only games uses the instance key, as do croft, claude-mitm-proxy and one ceo instance. Mostly, then, the choice follows whether a `cloudflare-zone` instance owns the zone, which the stance does not say. Main deploys a custom domain but leaves `deployUrl` empty (`:1458-1460`). Its cost, one hostname with two owners, is [cloudflare-zone](./cloudflare-zone.md)'s.

## Open questions

- Is a secret dropped from `workerSecrets` ever removed? The module makes no delete call; what `--secrets-file` does with a missing name was not checked. ceo removes them by hand ([engine-undeclared-state](./engine-undeclared-state.md)).
- Does item 1 belong in `apply`, or in a release script zbc ships?

Elsewhere: parley's deploy token from the run's environment, [engine-credential-lifecycle](./engine-credential-lifecycle.md); rollback, [engine-verbs](./engine-verbs.md); a destroy that leaves the hostname, [engine-undeclared-state](./engine-undeclared-state.md); verifying one Worker before the next, [engine-apply-scope](./engine-apply-scope.md).

## Evidence

Consumer paths are under `.consumer-survey/repos/<id>/`; `P` is `packages/infra/environments/production`. Main is `d450030`.

- **cedarpad** (0.33.0, unedited): `packages/canvas/scripts/deploy.sh:32-34` (domains by hand), `:55-72` (on `origin/main`), `:74-100` (clean tree, snapshot), `:105-119` (stamps, Docker config), `:142`, `:153-170` (poll); `packages/infra/environments/preview/www.ts:10-23`; `preview/canvas.ts:26-28`.
- **ceo** (fork, nearestRev 86441be; 28 production instances, five applied by CI): `packages/infra/modules/cloudflare/index.ts:196-219` and `:541`, `:767-770` (`heldWorkerSecrets`), `:523`, `:532`, `:557`; `P/key-broker.ts:122-126`; `packages/recon/scripts/wait-rollout.ts:1-31`, `:134-146`; `packages/recon/scripts/deploy.sh:80-125`.
- **crux** (stale at 9f13268): `.claude/skills/release/SKILL.md:270-300`; `.claude/agents/crux-release.md:84-86`; `P/cloud.ts:13-22`; `apps/cloud/wrangler.jsonc:42`. Applied: `/health` answers the release tag's version.
- **employee-hr** (fork, nearestRev 3f30e5f): `packages/infra/test/d1-access.test.ts:226-236`; the marketing site's production instance (`PUBLIC_*` on the build command); `apps/leave-guide/wrangler.jsonc:20-24`; the site's README, on dating its corrections (`wrangler deployments list`).
- **foothill-metabolic** (fork, nearestRev e83bf83): `packages/infra/environments/preview/foothill-metabolic-cf.ts:26-37`; `packages/foothill-metabolic/wrangler.jsonc:27-45` (routes under `env.production` after a preview took the domain).
- **games** (0.22.0): `scripts/release.mjs:112-151`, `:389-408`, `:416-457`; `P/games.ts:23-35`; `packages/marketplace/wrangler.jsonc:85-88`.
- **leeandco** (stale copy): `P/leeandco.ts:114-138`, `:211-217`; `.claude/skills/deploy-leeandco/SKILL.md:112-125`; `packages/infra/tests/production-instances.test.ts:683-719`, `:1179-1192`.
- **lofi**: `wrangler.jsonc:9-12`; live, by the asset names it serves. **lov**: `packages/lov/wrangler.jsonc:14`.
- **parley** (fork of 05af441, one function): `wrangler.jsonc:10-14`.
- **qom** (stale): `packages/infra/tests/qom-site.test.ts:106-109`, `:139-140`, `:147-157`, `:177`; `packages/qom/wrangler.jsonc:82-106`.
- **radiolo** (0.30.2): `packages/infra/tests/admin.test.ts:141`, `:228-251`; `packages/admin/wrangler.jsonc:15-19`.
- **railmid** (0.30.2): `packages/infra/test/rehearse.ts:1-24`; `P/railmid.ts:137-167`; `apps/server/wrangler.jsonc:46-57`; `.claude/skills/release/SKILL.md:324-331`.
- **splown** (ceo's fork, byte for byte): `wrangler.jsonc:25-40`; `P/feed-backup.ts:22-29` (no apply shown).
- **varnick-app** (stale): `site/wrangler.jsonc:5-9`. **web** (0.30.2): `apps/web/wrangler.jsonc:34-40`.
- **stiqr** (history): `docs/runbooks/dns-cutover-stiqr.md:32-34`.
- **main**: `:241-282` (`awaitServed`), `:841-876` (`builtConfigOf`), `:981` on (no `actions`, no `ready`), `:1082`, `:1106-1123`, `:1240`, `:1383-1393` (argv, inside `apply`), `:1446-1451` (a deploy with no "Deployed … triggers" line throws), `:1539-1558`. Out of date there: `cloudflare/registry.json:14` still asks for a `secrets.yaml` fallback at teardown (`:994-1000` says none is needed), and `wiring.md:100-102` calls an untargeted build the production build (`:861-866` refuses it for a named one).
