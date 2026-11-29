# gcp — new

**Consumers:** ceo, employee-hr, foothill-metabolic  ·  **Deployed in production by:** foothill-metabolic (applied by CI in production and preview); ceo declares `gcp-pubsub` in production (applied by hand, not shown); employee-hr by a script outside zbc

## What they needed

Two things. A Google resource that has to be created *as* a service account the same apply just minted: foothill-metabolic's scheduler books onto a Calendar the account owns, and its Worker gets the key, the account's email and the calendar id as secrets in one apply. And Google auth that is not a service-account key: ceo's organisation blocks key creation, and employee-hr needs grants a service account cannot hold.

## The interface, from 3 implementations

### A service account and what it owns — foothill-metabolic (ceo: the same file, unused)

One lineage: foothill's `gcp` is byte-identical to ceo's, carried over when foothill was extracted, and main's `gcp-service-account` descends from it. ceo's copy has no instance and is unapplied.

Config `projectId`, `serviceAccountId`, `displayName`, `maxKeys` (5), `calendarSummary`, `calendarTimeZone`; outputs `saKey`, `saEmail`, `calendarId`. It creates the account if absent, mints a key every apply, prunes the oldest beyond `maxKeys`, then finds the calendar by exact title among the account's own, else creates it. A rename therefore creates a second calendar, and the time zone is set only at creation. No `destroy`. One permanent preview account, apart from production's, is shared by every open PR.

Main agrees on the account half: a fresh key per apply, a prune to a cap, and both retries. The consumer's logged key id and unredacted key output are its own vintage, not gaps.

By hand in both: enabling the Calendar API, the free/busy share of a person's calendar to the account, and the bootstrap key, made after a one-time `gcloud auth login`.

### Google auth that is not a service-account key — ceo, employee-hr (independent)

ceo's `gcp-pubsub` converges a Pub/Sub topic, a publisher grant, a push service account and a push subscription, authenticated by the operator's own `gcloud` login: it takes no secret, names the account the apply must run as (`operatorAccount`), and refuses with the command to type when `gcloud` is absent or signed in as someone else. Config `projectNumber`, `operatorAccount`, `topicId`, `subscriptionId`, `pushServiceAccountId`, `pushEndpoint`; no `destroy`. The Worker that uses its outputs deliberately does not import it, so a deploy never needs `gcloud`; that edge is [engine-apply-scope](./engine-apply-scope.md)'s.

employee-hr's consent command obtains per-scope refresh tokens through a loopback redirect with PKCE, checks the scope granted is exactly the one asked for, and stores the token through sops. It is interactive and runs on the operator's machine. The write to the secrets file is [engine-credential-lifecycle](./engine-credential-lifecycle.md)'s.

## What it takes upstream

**The Calendar half.** Main left it out by decision (`gcp-service-account/index.ts:16-22`): a module that wants it imports this one and reads `saKey`. A consumer can write that today; upstream it would be a `google-calendar` module with `"modules": ["gcp-api"]` and a Calendar API root beside `IAM_API` (`gcp-api/index.ts:17`). No test runs a dependent against `gcp-service-account` and no example dependent ships. Open: identity by title, a time zone never converged, whether a calendar gets a `destroy`, and the free/busy share, which nothing automates.

**An operator's login as the credential.** `gcp-api` authenticates only with a service-account key and rules out a shelled `gcloud` because a CI runner has none (`gcp-api/index.ts:8-10`). ceo's module is the case where no key can exist. Open: whether `gcp-api` takes a second token source, and how a module says it applies only from an operator's machine.

**OAuth consent.** Not expressible as `apply`. An operator action (ADR-0017) is the nearest shape; nobody tried it.

**`gcp-service-account`, as foothill would meet it.** No surveyed consumer instantiates it.

- Closed by #193: a PR-shared preview account deleted when any PR closes. `retain: true` keeps an instance out of `zbc destroy` (`src/define-module.ts:103-123`; `engine/destroy.ts:56-66`). The module's own guidance still names only `ephemeral: true` (`gcp-service-account/index.ts:37-42`; `registry.json:12`).
- The engine allows `ephemeral` on a `rotates: 'each-apply'` output whose holders are outside the run; only `'never'` is refused (`engine/resolve.ts:133-145`). On a shared account that deletes every other open preview's key on each apply.
- Per-PR accounts make `destroy` safe (`gcp-service-account/index.ts:292-295`), but each needs its free/busy share granted by hand.
- Preview and production sharing one account is [engine-credential-lifecycle](./engine-credential-lifecycle.md)'s.
- The header says the 404 on a new account's keys endpoint "is now `ready`" (`gcp-service-account/index.ts:32-35`), as do `src/types.ts:61-63` and `README.md:219`. `apply` retries it (`:231-240`); `ready` proves the minted key gets a token (`:266-285`), as `README.md:229` says.
- Adoption takes `zbc update`, which overwrites every module directory whose name the CLI bundles (`utils/copy-refresh.ts:158-176`). That brings main's `cloudflare`, where each secret is an explicit `{ name, from, output }` (`cloudflare/index.ts:44-46`); foothill's copy syncs `GCAL_*` from imports implicitly. The upgrade then stops refreshing the Worker's key while `maxKeys` goes on pruning: [distribution-drift](./distribution-drift.md). Nothing upstream emits `calendarId`.

## Evidence

Main is `a38b837`. Bare `gcp-service-account/`, `gcp-api/` and `cloudflare/` are under `packages/cli/templates/infra/modules/`; `src/define-module.ts` and `src/types.ts` under `packages/cli/templates/infra/`; `engine/` and `utils/` under `packages/cli/src/`; `README.md` is the repository root's. Consumer paths are under `.consumer-survey/repos/<id>/`.

- **foothill-metabolic** (`1637bc0`; novel, no fork point: the file predates main's module, `5b8d011`):
  - `packages/infra/modules/gcp/index.ts:10-12,16-21,23-25` (header), `:87-91` (config), `:100-101` (bootstrap key), `:117-126` and `:145-156` (the two retries), `:129` (key id logged), `:131-143` (prune), `:157-176` (calendar by title), `:180` (no destroy).
  - Instances `packages/infra/environments/{production,preview}/gcal.ts:6-9,11-12,14-22`, imported at `production/foothill-metabolic-cf.ts:3,46-47` and `preview/foothill-metabolic-cf.ts:3,52-54`.
  - Applied by CI: `.github/workflows/production.yml:8,33` (paths filter) and `preview.yml:48`; preview destroyed on PR close, `preview.yml:80-97`.
  - Why a service account, the `gcloud` bootstrap, and a zbc module "deliberately deferred": `docs/decisions/0017-own-scheduling-replace-reclaim.md:38-42`.
- **ceo** (`88a55e3`):
  - `packages/infra/modules/gcp/index.ts`, byte-identical to foothill's; no instance imports it.
  - `packages/infra/modules/gcp-pubsub/index.ts:5-21` (the four resources), `:23-38` (the operator's credential), `:152-181` (the `gcloud` refusals), `:306-334` (config and outputs), `:336` (`apply(config)`, no context), `:411` (no destroy). Its header says it was written and tested without access to the project (`:55-57`). Instance `packages/infra/environments/production/inbox-google.ts:1-27`, not imported by the Worker's instance (`:21-27`).
- **employee-hr** (`efc8344`): `apps/leave-guide/sources/bin/consent.ts:1-12,36-37`; `apps/leave-guide/sources/lib/consent.ts:66-94,185,212-221`; `apps/leave-guide/sources/README.md:311-331`.
- **main:** account half, `gcp-service-account/index.ts:148` (`maxKeys`, default 3, at most 10), `:151` (`credentialSecret`), `:168-169` (`saKey` a secret output), `:204-214` (undelete), `:297` (`destroy`); first shipped in `5b8d011` (#132). `gcp-api` is named for module authors at `plugin/skills/zbc/modules.md:44`. `ls packages/cli/templates/infra/modules/` has no calendar or Pub/Sub module. Main's shipped preview workflow destroys on PR close (`packages/cli/templates/workflows/preview.yml:86`).
- Vendored and not instantiated: agent-lab, croft, games and lofi, at `vendor/zbc/modules/gcp-service-account/`.
