# single-consumer-modules: new (parked), and one deleted upstream

**Consumers:** ceo, crux, leeandco, web, youbuzz; varnick (frozen at 2026-10-19); railmid has one of the needs without a module (7)  ·  **Deployed in production by:** leeandco's membership (applied 2026-12-07), ceo's rented server (applied), crux's ruleset (active, applied with `gh api`), youbuzz's `vercel` (applied by CI 2026-11-10); ceo's PostHog and Neon are declared, apply not shown

None has a module on main. Each need has one implementation, or two that share no code, so nothing converges here; the question for each is whether it belongs upstream at all.

| Parked need | Who | Where the bar is in question |
|---|---|---|
| Cloudflare account membership | leeandco; varnick (frozen) | administering an account a client owns |
| A required check on `main` | crux, web; ceo cannot | a code-host setting that needs an admin credential, and a paid plan on a private repository |
| A rented dedicated server | ceo | one provider, one machine, a module that can spend money |
| PostHog dashboards | ceo; railmid by hand | analytics configuration on a personal API key |
| Neon | ceo | one test instance |
| OBS Studio | ceo | one desktop machine |
| varnick's client estate | varnick (frozen) | one product, never run |
| `vercel` | youbuzz | deleted here in July 2026, still deploying there |

## Cloudflare account membership

**Needed.** Who may administer an account, as repo state. leeandco converges a declared list of members and role names. varnick's `client-account` only verifies that a named owner is an accepted Super Administrator.

**Interface.** `members[{ email, roles[] }]`, `allowDelete` (default false), `apiToken: { from, output }`; outputs `members`, `pending`, `created`, `undeclared`, `removed`, `changed`; no `destroy`. Even with `allowDelete` it refuses to remove the last administrator or the whole membership. A pending invitation is its own output, because converged is not the same as able to sign in. POST and PUT want opposite role shapes. The two disagree on which roles count as administrator.

**Upstream.** A new module from leeandco's 512 lines and 292-line test, on main's `cloudflare-api`. Nothing on main reads `/members`. The write scope, Account Settings Write, can also create a Super Administrator, so leeandco mints a token for this module alone; main probes only the Read half (`cloudflare-token/index.ts:147`).

## A required check on `main`

**Needed, twice.** A `main` that refuses deletion, force-pushes and any change whose check has not passed. crux keeps the ruleset as JSON and an admin applied it once; it is active. web had branch protection for a day at most in August 2026, until the repository went private; its settings are kept in a document for whoever restores them. ceo's plan refuses rulesets outright.

**Interface.** Both require one check named after a workflow job, forbid deletion and force-push, and ask for no reviewer. Both warn that renaming the job blocks every later pull request with no error saying why. They differ on the admin: crux bypasses for its release commit, web left `enforce_admins` off.

**Upstream.** A module converging one repository ruleset over GitHub's REST API; no module on main calls it. It would close crux's case only: for web and ceo the blocker is the plan. The credential that converges the rule can also lift it, and crux keeps it off CI. A check that the job name still exists needs no credential and would serve both.

## A rented dedicated server (new)

**Needed.** What the provider holds for one OVH server, as code: edge firewall, boot mode, monitoring, reverse DNS; and its order, delivery and end.

**Interface.** `keySecret`, `server` and `address` (both or neither), `fence`, `firewall`, `boot`, `monitoring`, `noIntervention`, `reverse`, `plan` with the approved price, `adoptedOrder`. `apply` converges settings and never orders; `check`, `quote`, `delivery` and `renewal` only read; `order`, `end` and `reboot` are irreversible. It reads everything back and fails unless equal.

**Upstream.** Nothing on main names a server provider. About 1,300 lines plus tests, used by two repositories of one author. The reusable part is the order's gate, told in [engine-verbs](./engine-verbs.md).

## PostHog, Neon, OBS

- **PostHog** (119 lines). `projectId`, `host`, `dashboards[]`, `insights[]`; upserted by name. PostHog allows duplicate names, so nothing detects orphans or drift. railmid keeps its funnel in the console because CI "must not acquire" a personal key.
- **Neon** (769 lines). A project, a database, a writer and a proven read-only role. It writes passwords to a sops file from `apply` and reads its API key from the environment. Main now has a pattern for both: an action that stores (#239), and a root read from the environment (#242). The file it writes belongs to no environment, which is still open ([engine-credential-lifecycle](./engine-credential-lifecycle.md)).
- **OBS** (768 lines). Scenes, sources and settings over obs-websocket, `prune` off by default. The general part is `capture`, which writes the instance file from the running app: main has no such command (`src/index.ts:20-29`; [engine-undeclared-state](./engine-undeclared-state.md) carries adoption).

## `vercel`, deleted upstream

youbuzz's copy matches our last revision but for formatting; the two repositories wrote it between them in April 2026. It still deploys a Next.js monorepo to production, and it never pulls from us, so the deletion (feee322, 2026-07-10) cost it nothing. One consumer on its own copy is not demand to bring it back. Two things it does that a Worker here does not: one Vercel project per environment, so previews of two open pull requests share one and closing either deletes it; and every string output of every import becomes a runtime variable, a forwarding main dropped from `cloudflare` on purpose.

## varnick's client estate (frozen at 2026-10-19)

`client-account`, `client-domain`, `client-preview` and their library, for a Cloudflare estate in an account the client owns. None of it ran. Still absent on main: an account-name check before writing (`cloudflare-zone/index.ts:209,770-777` compares the zone's account id only), a registrar read, and a deploy over REST multipart. The shared `{ from, output }` schema is mostly closed by #236 (`cloudflare-api/index.ts:309-312`, five modules); `cloudflare`, `cloudflare-access` and `cloudflare-zone` keep their own. `context.ts:93-96` still justifies `ctx.outputValue` with a consumer that never read it.

Moved out this run: `mac-agent` ([host-modules](./host-modules.md)), `gcp-pubsub` ([gcp](./gcp.md)).

## Evidence

Main is d450030; `<module>/index.ts` is under `packages/cli/templates/infra/modules/`, `context.ts` under `packages/cli/templates/infra/src/`, `src/` under `packages/cli/`. Consumer paths are under `.consumer-survey/repos/<id>/`.

- **Membership.** leeandco (3d4d3a2; novel; applied, 38fcad92): `packages/infra/modules/cloudflare-account-member/index.ts:49-58,161,254-293,325-344,374-393,399-409,451-457`; instance `packages/infra/environments/production/leeandco-members.ts`; token `leeandco-members-token.ts:56`. varnick (never run): `packages/infra/modules/client-account/index.ts:49,112-198,274-324,394-441`. main: `git grep -i -E '/members|Super Administrator'` over `templates/infra` and `src` is empty.
- **Required check.** crux (5696603; `active` in GitHub's rulesets API, 2026-12-23): `.github/main-ruleset.json:1-28`; `docs/runbooks/protect-main.md:10-14,20,84-85`. web (59fc638; not live): `WORKSPACE.md:109-152`. ceo (2ece5ca): `.github/workflows/test.yml:30-31`. main: `api.github.com` appears only in `templates/apps/warehouse/connectors/github.py`.
- **Dedicated server.** ceo (novel): `packages/infra/modules/ovh-dedicated-server/index.ts:420-473`, `plan.ts:74-113`, `order.ts:116,176`; instance `packages/infra/environments/ryzen-9/ovh-1-server.ts` (`retain: true`); applied and read back equal, `packages/infra/environments/ryzen-9/README.md:4288-4290`.
- **PostHog.** ceo (novel): `packages/infra/modules/posthog/index.ts:4-18,46-58`; instance `packages/infra/environments/production/roamside-analytics.ts`, outside the five instances CI applies. railmid (a78f08e): `docs/analytics/funnel.md:599-602`; `packages/infra/scripts/posthog.sh:15-17`.
- **Neon.** ceo (novel): `packages/infra/modules/neon/index.ts:21-31,72-97,107-128`; instance `packages/infra/environments/production/croft-catalog-neon-test.ts`.
- **OBS.** ceo (novel): `packages/infra/modules/obs/index.ts:407-453`; `capture.ts:1-14`; instance `packages/infra/environments/workstation/obs.ts`, applied from one machine.
- **vercel.** youbuzz (2e82640; stale at d82840f, formatting only; production runs succeeded 2026-04-27 to 04-29 and 2026-11-10): `packages/infra/modules/vercel/index.ts:200-236,269-293,344`; `packages/infra/environments/production/web.ts:4-19`; `.github/workflows/preview.yml:71-91`.
- **varnick's estate** (frozen at 2026-10-19; novel, at 93d7243; written in foundry from 7d55a3bc, removed there in ab0cede2): `client-account/index.ts:13-198,343-390,475-492`; `client-domain/index.ts:14-64,211-274`, `purchase.ts:467-474`; `client-preview/index.ts:23-100,285-314,534-562`; `client-core/index.ts:3-154`; `EXIT.md:304-321`.
