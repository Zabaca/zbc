# single-consumer-modules — new (parked)

**Consumers:** ceo, crux, leeandco, varnick (frozen at 2026-10-19); web and railmid have two of the needs without a module  ·  **Deployed in production by:** leeandco and ceo declare theirs in production (applied by hand, not shown); crux's ruleset was applied once with `gh api`; varnick's never ran

None has a module on main, and nothing converges inside this case: each need has one implementation, or two that share no code. Paths on main start at `packages/cli/`.

| Parked need | Who | Where the bar is in question |
|---|---|---|
| Cloudflare account membership | leeandco, varnick (frozen) | administering an account a client owns |
| A required check on `main` | crux; web and ceo could not | a code-host setting needing an admin credential |
| PostHog dashboards | ceo | analytics configuration on a personal API key |
| Neon | ceo | one test-named instance |
| OBS Studio | ceo | one machine |
| varnick's client estate | varnick (frozen) | one product, never run |

## Cloudflare account membership

**Needed.** Who may administer a Cloudflare account, as repo state. leeandco's `cloudflare-account-member` converges a declared list of members and role names, removing one only with `allowDelete: true`, and refusing to remove the last administrator or everybody even then. varnick's `client-account` (frozen, never run) only verifies that a named owner is an accepted Super Administrator.

**Interface.** leeandco: `members[{ email, roles[] }]`, `allowDelete`, `apiToken: { from, output }`; outputs `members`, `pending`, `created`, `undeclared`, `removed`, `changed`; no `destroy`. Role names resolve to ids over a list it asks for at 200 per page, because the role it hinges on sits past the default page. A pending invitation is its own output: converged is not the same as able to sign in. POST and PUT take opposite role shapes. The two implementations share no code and differ on which roles count as administrators and on exact against prefix role matching.

**Upstream.** A new module from leeandco's 512 lines and 292-line test, on main's `cloudflare-api` and `ctx.output`; nothing on main reads `/members`. Adding a member needs Account Settings Write, which can also create a Super Administrator and has no narrower group, so leeandco mints a token for this module alone; main's `cloudflare-token` probes Account Settings Read (`templates/infra/modules/cloudflare-token/index.ts:147`).

## A required check on `main`

**Needed.** A `main` that refuses deletion, force-pushes and any change whose check has not passed. crux's ruleset is a JSON payload applied once by an admin with `gh api`, because CI's token lacks `administration`; it requires a pull request and one check named after a workflow job, with an admin bypass for its release commit, and its runbook warns that renaming the job blocks every later pull request. web had protection for about an hour, until the repository went private; ceo's plan refuses rulesets outright.

**Upstream.** A module converging a repository ruleset over GitHub's REST API. No module on main calls `api.github.com` (only `templates/apps/warehouse/connectors/github.py:140`). Three facts bear on it: the credential that converges the rule can lift it, and crux keeps it off CI; two of three repositories cannot have the rule on their plan; the live one is public.

## PostHog dashboards

**Needed.** ceo declares insights and dashboards in one production instance, upserted by name. railmid keeps its funnel in the console because CI "must not acquire" a personal API key.

**Interface.** Config `projectId`, `host`, `dashboards[{ name, description }]`, `insights[{ name, description, query, dashboards }]`; output `dashboardUrls`; secret `POSTHOG_FULL`, read from the raw secrets record. Names are the key, and PostHog allows duplicates, so nothing detects orphans or drift.

**Upstream.** ceo's 119 lines, plus pagination and drift handling it deferred. `git grep -il posthog -- packages/cli/templates/infra` is empty.

## Neon

**Needed.** One Neon project per catalog: project, database, a writer role, and a read-only role made and proved by SQL, with the direct host as output.

**Interface.** Config `orgId`, `projectName`, `regionId`, `pgVersion`, `secretsFile`, `writerPasswordSecret`, `readerPasswordSecret`, `apiKeyEnv`, `roll`. It repeats the three workarounds of ceo's `r2-keys`: passwords written to a sops file by the module itself, the API key read from the apply's environment so CI's key cannot decrypt it, and a warning in place of a throw when the key is absent. Those belong to [cloudflare-token](./cloudflare-token.md) (a credential that outlives the apply) and [engine-credential-lifecycle](./engine-credential-lifecycle.md) (the write).

**Upstream.** A new module; no file under `packages/cli/templates/infra/modules/` names Neon.

## OBS Studio

**Needed.** ceo reconciles OBS Studio's scenes, sources, filters and settings over obs-websocket against the running app, since OBS rewrites its files on exit. `capture.ts` writes the instance file from the running app.

**Interface.** Config `host`, `port`, `configPath`, `scenes`, `video`, `currentScene`, `recordDirectory`, `profileParameters`, `prune` (off by default); outputs `url`, `scenes`.

**Upstream.** The general part is capture, an instance file written from live state: main has no capture or import command (`src/index.ts:20-27`), and an action takes no per-run `--out` ([engine-verbs](./engine-verbs.md)).

## varnick's client estate (frozen at 2026-10-19)

A client's Cloudflare estate in an account the client owns: `client-account`, `client-domain`, `client-preview` and their library `client-core`. None of it ran. Carried from the last run, and still absent on main:

- an account-name check before writing: every `accountId` is a plain `z.string()` (e.g. `templates/infra/modules/cloudflare-zone/index.ts:209`), and the zone module checks only its zone's account id (`:768-773`);
- a registrar read;
- a deploy from memory over REST multipart (`git grep -E 'FormData|multipart|cfUpload'` over `templates/infra` and `src` is empty);
- a shared `{ from, output }` schema: five Cloudflare modules declare their own `apiToken` (`cloudflare-access/index.ts:105`, now a union taking `{ secret }`; `cloudflare-tunnel/index.ts:111`; `cloudflare-zone/index.ts:219`; `cloudflare/index.ts:475`; `d1/index.ts:231`), and `ctx.imports` is still the raw record (`templates/infra/src/types.ts:100`).

A citation on main does not hold: `templates/infra/src/context.ts:92-95` justifies `ctx.outputValue` with `client-account`'s `nameServers`, which nothing in varnick read or re-derived. `client-domain` as an action would take no arguments ([engine-verbs](./engine-verbs.md)).

Closed by #192: zone creation, which the last run pointed to as open, shipped as `createIfAbsent` ([cloudflare-zone](./cloudflare-zone.md)).

## Evidence

Main is `a38b837`. Consumer paths are under `.consumer-survey/repos/<id>/`.

**Cloudflare account membership**

- leeandco (`eaa5958`; novel): `packages/infra/modules/cloudflare-account-member/index.ts:49-58,132,161,163,203,265-293,328,341,374-393,399-409,457,478-485` and its 292-line `index.test.ts`; instance `packages/infra/environments/production/leeandco-members.ts:59-83` (three Super Administrators, `allowDelete: false`); token `leeandco-members-token.ts:9,26-27,57`.
- varnick (frozen at 2026-10-19; never run, `EXIT.md:309-311`): `packages/infra/modules/client-account/index.ts:49,112-198,274-324,394-441`, `index.test.ts:123-139`.
- main: `git grep -i -E '/members|account_members|Super Administrator'` over `templates/infra` and `src` finds nothing.

**A required check on `main`**

- crux (`85719e7`; re-verified this run): `.github/main-ruleset.json:1-28`; `docs/runbooks/protect-main.md:10,20,33,84-85`.
- web: `WORKSPACE.md:109-114`. ceo: `.github/workflows/test.yml:16-19`.

**PostHog dashboards**

- ceo (`88a55e3`; novel): `packages/infra/modules/posthog/index.ts:6,46-58,95`; instance `packages/infra/environments/production/roamside-analytics.ts:19-24`, outside the four instances CI applies (`.github/workflows/production.yml:113,137,162,186`).
- railmid: `docs/analytics/funnel.md:599-602`; `packages/infra/scripts/posthog.sh:8-18`.

**Neon**

- ceo (novel): `packages/infra/modules/neon/index.ts:11,21-31,72-92,107-128,141-151,207-219,254-256`; instance `packages/infra/environments/production/croft-catalog-neon-test.ts:16-20,30`.

**OBS Studio**

- ceo (novel): `packages/infra/modules/obs/index.ts:409-453,475-488` (768 lines); `capture.ts:1-14`; instance `packages/infra/environments/workstation/obs.ts:9-13`; the environment applies from one machine, `zbc.config.ts:10-11`.
- main: `git grep -i -E 'obs-websocket|obsws' -- packages/cli` finds nothing; `zbc run` takes an environment, an instance, an action and `--yes` (`src/commands/run.ts:20-37`).

**varnick's client estate** (frozen at 2026-10-19; carried unchanged from that run; all novel, surveyed at 93d7243)

- `client-account`: `packages/infra/modules/client-account/index.ts:13-108,112-198,343-345,365-390,475-492`, `EXIT.md:304-321`.
- `client-domain`: `index.ts:14-64,211-274`, `purchase.ts:467-474`.
- `client-preview`: `index.ts:23-100,285-314,534-562`, `index.test.ts:1165-1178`.
- `client-core`: `index.ts:3-154`, its token resolver's string rule at `:147-152`.
- The citation: outside `vendor/`, `nameServers` appears only in `client-account`; `vendor/zbc/src/types.ts:7-11` passes importers raw outputs.
- Lineage: written in foundry from 7d55a3bc (2026-08-05), removed in ab0cede2 (2026-08-08).
- main: "registrar" appears only in `cloudflare-zone` comments and messages (`templates/infra/modules/cloudflare-zone/index.ts:85-93`); the `--yes` gate at `src/engine/actions.ts:106-109`.
