# turso: upgrade

**Consumers:** foothill-metabolic, youbuzz (2)  ·  **Declared in production by:** both, each with `migrationsDir`  ·  **Applied:** both, by their CI (youbuzz last on 2026-11-10)

Both run older verbatim copies of the module, so neither is a fork. `migrationsDir` is youbuzz's own (2026-04-27, two days before ours), and youbuzz runs its own CLI: nothing released since April reaches it unless it copies it. Main's module changed only in punctuation since the last run, and nothing below closed.

## What is still needed, and by whom

Bare line numbers are main's `packages/cli/templates/infra/modules/turso/index.ts`.

**1. Proof the migrations ran** (foothill-metabolic). drizzle runs only journal entries dated later than the last one recorded, so once a future-dated entry has run, a later migration dated before it is skipped, and the module still prints `✓ Migrations applied` (`:188-190`). It happened in production: the site shipped without a table and a column and its admin answered 500 until the database was repaired by hand. The guard it keeps is a test in its suite that the journal's `when` values strictly increase. Both consumers' journals do today, but youbuzz has no guard, and four of foothill-metabolic's nineteen entries carry hand-set times.

- After `migrate()`, read `__drizzle_migrations` back and fail on any journal entry without a row, naming it. The CI test cannot see this; only the apply can.
- Before it, refuse a journal whose `when` values do not increase.

Nothing under `packages/cli` reads a journal or that table. The schema calls `migrationsDir` "Idempotent" (`:100-103`), and the catalog lists it with no caveat (`plugin/skills/zbc/modules.md:67`). D1 has no such trap: wrangler's ledger goes by file name ([d1](./d1.md)).

**2. An instance's outputs without an apply** (foothill-metabolic). A one-off script rewrites stored results in production. It needs the two values the instance emits, `databaseUrl` and `authToken`, and its comment says to mint the token by hand. This case owns the topic; [cli-gaps](./cli-gaps.md) links here. On main:

- No command reads an output without applying its instance (`src/index.ts:20-29`). `zbc apply production <instance> --json` also migrates production from the operator's checkout (`:172-193`) and mints one more token.
- `zbc secret exec` (#320) puts secrets in a command's environment, but only keys of `secrets.yaml`, never outputs (`src/commands/secret.ts:462-560`).
- An action could now mint a short-lived token and store it (`ctx.storeSecret`, #239). `turso` declares no action, and an action takes no input.

The smallest change inside `turso` is an action that mints with a chosen `authorization` (read-only for a dry run) and an expiry, without converging.

**3. The token itself** (both). Every apply mints a full-access token with no expiry and revokes none (`:166-168`). `authToken` is not a declared secret output (`:106-109`), so `--json` writes it verbatim (`src/engine/apply.ts:213`); declaring it a secret output is this case's to carry.

## Closed on main, now shown to matter

Main waits for a new database to answer (`:31-51`, `:186`) and uses the hostname the API returns (`:160`). Both consumers' copies predate this by days or months: they guess the hostname and connect at once. On 2026-12-14 a foothill-metabolic preview apply failed on a 404 about two seconds after creating its database, leaving a database and no Worker. The same code had passed a week earlier, so it is a race. How long the 404 lasts is unknown, so this does not show that main's ten tries, two seconds apart, are enough.

`retain` (#193) keeps `zbc destroy` off a production database. Neither consumer's engine has it.

## Open questions

- Should zbc, which other companies run against their own production, offer an operator path to a module's credential at all?
- Is reading drizzle's ledger table safe across drizzle versions? Its shape is not ours.

Elsewhere: `destroy` reporting any failure as "not found" (`:206-211`), [engine-undeclared-state](./engine-undeclared-state.md); a local database per worktree, [cli-gaps](./cli-gaps.md); why neither copy moves, [distribution-drift](./distribution-drift.md).

## Evidence

Consumer paths are under `.consumer-survey/repos/<id>/`. Main is `d450030`; `src/`, `plugin/` and `templates/` are under `packages/cli/`.

- **foothill-metabolic** (copy mode, no stamp; stale): `packages/infra/modules/turso/index.ts:73-75` (a token each apply), `:77` (the guessed hostname), `:80-98`; `packages/infra/environments/production/turso.ts:3-10`. Guard: `packages/foothill-metabolic/src/lib/schema.migration.test.ts:55-75`; `packages/foothill-metabolic/drizzle/meta/_journal.json` (entries 2, 8, 9 and 10 hold whole-second times). Script: `packages/foothill-metabolic/scripts/backfill-rmr.ts:6-14`, `:57-60` (dry run unless `--apply`; no recorded run). Preview runs of 2026-12-14 (failed) and a week earlier (passed). Production CI: `.github/workflows/production.yml:33`.
- **youbuzz** (our d82840f, reformatted; private): `packages/infra/modules/turso/index.ts:73-75`, `:77`, `:80-101`; `packages/infra/environments/production/main-db.ts:3-11`; `packages/infra/environments/preview/main-db.ts` (a database per pull request, `ephemeral`); journal of five entries, in order. CI applied production on 2026-11-10.
- **Dependencies** (carried from an earlier run, not reopened): drizzle-orm's libsql migrator compares each entry's `when` with the latest recorded one; `@tursodatabase/api` 2.0.5 takes `authorization` and `expiration` on `createToken` and offers only a database-wide `rotateTokens`.
- **main**: `templates/infra/modules/turso/index.ts` as cited; `src/commands/apply.ts:31`; `src/commands/run.ts:22-39` (no argument for an action's input); `templates/infra/src/types.ts:199` (`storeSecret`).
