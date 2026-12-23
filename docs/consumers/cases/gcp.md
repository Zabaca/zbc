# gcp: new

**Consumers:** ceo, employee-hr, foothill-metabolic  ·  **Deployed in production by:** foothill-metabolic (`gcp`, applied by CI in production and preview); ceo (`gcp-pubsub`; its declaration adopts what web's copy of the same instance applied by hand); employee-hr by a script outside zbc

## What they needed

Two things. A Google resource that has to be created *as* a service account the same apply just minted: foothill-metabolic's scheduler books onto a Calendar the account owns, and its Worker gets the key, the account's email and the calendar id as secrets in one apply. And Google auth that is not a service-account key: ceo's organisation blocks key creation, and employee-hr needs grants a service account cannot hold.

## The interface, from 3 implementations

### A service account and what it owns: foothill-metabolic

One lineage: the module was written in ceo, carried over when foothill was extracted, and main's `gcp-service-account` descends from it. ceo has since deleted its unused copy, so foothill is the only holder.

Config `projectId`, `serviceAccountId`, `displayName`, `maxKeys` (5), `calendarSummary`, `calendarTimeZone`; outputs `saKey`, `saEmail`, `calendarId`. It creates the account if absent, mints a key every apply, prunes the oldest beyond `maxKeys`, then finds the calendar by exact title among the account's own, else creates it. A rename therefore creates a second calendar, and the time zone is set only at creation. No `destroy`. One permanent preview account, apart from production's, is shared by every open PR.

Main agrees on the account half: a fresh key per apply, a prune to a cap, and both retries. The consumer's logged key id and unredacted key output are its own vintage, not gaps.

By hand in both: enabling the Calendar API, the free/busy share of a person's calendar to the account, and the bootstrap key, made after a one-time `gcloud auth login`.

### Google auth that is not a service-account key: ceo, employee-hr (independent)

ceo's `gcp-pubsub` converges a Pub/Sub topic, a publisher grant, a push service account and a push subscription, authenticated by the operator's own `gcloud` login: it takes no secret, names the account the apply must run as (`operatorAccount`), and refuses with the command to type when `gcloud` is absent or signed in as someone else. Config `projectNumber`, `operatorAccount`, `topicId`, `subscriptionId`, `pushServiceAccountId`, `pushEndpoint`; no `destroy`. The Worker that uses its outputs deliberately does not import it, so a deploy never needs `gcloud`.

employee-hr's consent command obtains per-scope refresh tokens through a loopback redirect with PKCE, checks the scope granted is exactly the one asked for, and stores the token through sops. It is interactive and runs on the operator's machine. The write to the secrets file is [engine-credential-lifecycle](./engine-credential-lifecycle.md)'s.

## What it takes upstream

**The Calendar half.** Main left it out by decision (`gcp-service-account/index.ts:16-22`): a module that wants it imports this one and reads `saKey`. A consumer can write that today; upstream it would be a `google-calendar` module with `"modules": ["gcp-api"]` and a Calendar API root beside `IAM_API` (`gcp-api/index.ts:17`). No test runs a dependent against `gcp-service-account` and no example dependent ships. Open: identity by title, a time zone never converged, whether a calendar gets a `destroy`, and the free/busy share, which nothing automates.

**An operator's login as the credential.** `gcp-api` authenticates only with a service-account key and rules out a shelled `gcloud` because a CI runner has none (`gcp-api/index.ts:8-10`). ceo's module is the case where no key can exist. Open: whether `gcp-api` takes a second token source, and how a module says it applies only from an operator's machine.

**OAuth consent.** Not expressible as `apply`. An operator action (ADR-0017) is the nearest shape, and since #239 an action can store what it gets in `secrets.yaml`. No module does it and nobody tried; an action takes no input ([engine-verbs](./engine-verbs.md)).

**`gcp-service-account`, as foothill would meet it.** No surveyed consumer instantiates it.

- `retain: true` keeps a preview account shared by several PRs out of `zbc destroy`, but the module's own guidance still names only `ephemeral: true` (`gcp-service-account/index.ts:37-42`).
- The engine allows `ephemeral` on a `rotates: 'each-apply'` output whose holders are outside the run; only `'never'` is refused (`engine/resolve.ts:133-145`). On a shared account that deletes every other open preview's key on each apply.
- Per-PR accounts make `destroy` safe (`gcp-service-account/index.ts:286-296`), but each needs its free/busy share granted by hand.
- The header says the 404 on a new account's keys endpoint "is now `ready`" (`gcp-service-account/index.ts:32-35`), as do `src/types.ts:60-64` and `README.md:320`. `apply` retries it (`:230-239`); `ready` proves the minted key gets a token (`:273-285`), as `README.md:332` says.
- Adoption means moving to main's `cloudflare` too, where each secret is an explicit `{ name, from, output }`; foothill's copy syncs `GCAL_*` from imports implicitly. Nothing upstream emits `calendarId`.

## Closed since the last run

- **`zbc update` writing over foothill's own `cloudflare`**, which would have stopped refreshing the Worker's key: #235 keeps an edited module and names it. foothill has not run it.
- **A shared preview account deleted when any PR closes**: `retain`, #193. No consumer runs `gcp-service-account`, so nobody has taken it.

## Evidence

Main is `d450030`. Bare `gcp-service-account/` and `gcp-api/` are under `packages/cli/templates/infra/modules/`; `src/types.ts` under `packages/cli/templates/infra/`; `engine/` under `packages/cli/src/`; `README.md` is the repository root's. Consumer paths are under `.consumer-survey/repos/<id>/`.

- **foothill-metabolic** (`51c7423`; novel, no fork point: the file predates main's module, `5b8d011`):
  - `packages/infra/modules/gcp/index.ts:10-12,16-21,23-25` (header), `:87-91` (config), `:100-101` (bootstrap key), `:117-126` and `:145-156` (the two retries), `:129` (key id logged), `:131-143` (prune), `:157-176` (calendar by title), `:180` (no destroy).
  - Instances `packages/infra/environments/{production,preview}/gcal.ts:6-9,11-12,14-22`, imported at `production/foothill-metabolic-cf.ts:3,46-47` and `preview/foothill-metabolic-cf.ts:3,52-54`.
  - Applied by CI: `.github/workflows/production.yml:8,33` (paths filter) and `preview.yml:48`; preview destroyed on PR close, `preview.yml:97`. Last production run seen, 2026-12-07, minted a key, pruned one and found the existing calendar.
  - Why a service account, the `gcloud` bootstrap, and a zbc module "deliberately deferred": `docs/decisions/0017-own-scheduling-replace-reclaim.md:38-42`.
- **ceo** (`2ece5ca`; `gcp-pubsub`, novel):
  - `packages/infra/modules/gcp-pubsub/index.ts:5-21` (the four resources), `:23-38` (the operator's credential), `:152-181` (the `gcloud` refusals), `:306-334` (config and outputs), `:336` (`apply(config)`, no context), `:411` (no destroy). Its header says it was written and tested without access to the project (`:55-57`). Instance `packages/infra/environments/production/inbox-google.ts:1-27`, not imported by the Worker's instance (`:21-27`).
- **employee-hr** (`9d386e1`): `apps/leave-guide/sources/bin/consent.ts:1-12`; `apps/leave-guide/sources/lib/consent.ts:66-94,185,212-221`; `apps/leave-guide/sources/README.md:311-351`.
- **main:** account half, `gcp-service-account/index.ts:148` (`maxKeys`), `:151` (`credentialSecret`), `:168` (`saKey` a secret output), `:206-211` (undelete), `:297` (`destroy`); first shipped in `5b8d011` (#132). `gcp-api` is named for module authors at `plugin/skills/zbc/modules.md:70`. `ls packages/cli/templates/infra/modules/` has no calendar or Pub/Sub module. Main's shipped preview workflow destroys on PR close (`packages/cli/templates/workflows/preview.yml:90`).
- Vendored and not instantiated: agent-lab, croft, games and lofi, at `vendor/zbc/modules/gcp-service-account/`.
