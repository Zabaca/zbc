# turso — upgrade

**Consumers:** foothill-metabolic (1)  ·  **Declared in production by:** foothill-metabolic (the `leads` instance, with `migrationsDir`; applied by its production CI through the Worker that imports it)

foothill-metabolic's `turso` is a stale verbatim copy, not a fork. Main's `migrationsDir` branch differs from it in behaviour only by a reachability retry (`turso/index.ts:186`). The module's origin in youbuzz is in [distribution-drift](./distribution-drift.md).

## What they needed

### 1. Proof the migrations ran

`migrationsDir` runs drizzle's `migrate()` and prints `✓ Migrations applied` (`turso/index.ts:188-190`). drizzle runs only journal entries whose `when` is later than the latest `when` already recorded in `__drizzle_migrations`, so once a future-dated entry has run, a later migration dated before it is skipped and still reported as applied. A migration that fails still fails the apply.

That happened in production: a migration was skipped behind an earlier one with a later timestamp, the site shipped without a table and a column, and `/admin` returned 500s until the database was repaired by hand. The guard foothill-metabolic still runs is a test on every pull request that fails unless the journal's `when` values strictly increase. The journal today is in order; four of its nineteen entries carry round, hand-set timestamps.

### 2. A credential for a one-off script

`backfill-rmr.ts` rewrites stored results in the production database, dry-running without `--apply`. It reads the two values the `leads` instance emits, `databaseUrl` and `authToken`, from the environment, and its comment says to set them from `turso db show … --url` and "a minted token": one minted by hand, outside zbc. Its run history is not in the tree.

## The interface, from one implementation per need

1. **The guard** checks a precondition, the journal's order, in CI. It cannot see the outcome, which only the apply can. D1 consumers with versioned migrations use wrangler's ledger, which diffs by file name and cannot skip a file this way ([d1](./d1.md)).
2. **The credential** is a comment. The nearest built thing is the D1 script that mints a token for one command and deletes it ([d1](./d1.md)); the Turso client has no single-token revoke, so the equivalent there is a short expiry.

## What it takes upstream

### 1. Check the outcome

In `packages/cli/templates/infra/modules/turso/index.ts:172-193`:

- After `migrate()`, read `__drizzle_migrations` back and fail, naming the tags, on any journal entry without a row. Print the tags that ran.
- Before `migrate()`, refuse a journal whose `when` values do not strictly increase: foothill-metabolic's test, where it cannot be skipped.

Nothing under `packages/cli/` reads a journal or that table. The schema comment calls `migrationsDir` "Idempotent" (`turso/index.ts:100-103`) and the plugin catalog lists it without a caveat (`plugin/skills/zbc/modules.md:41`).

### 2. An instance's outputs without an apply

This case owns the topic; [cli-gaps](./cli-gaps.md) and [engine-verbs](./engine-verbs.md) link here. No command on main reads an output without applying its instance (`src/index.ts:19-28`), and the existing routes do not fit:

- `zbc apply production leads --json <path>` (`commands/apply.ts:31`, `:98-114`) is an apply: it mints one more full-access token (`turso/index.ts:166-168`) and migrates production from the operator's checkout (`:179-190`). It writes `authToken` to the file verbatim, because turso declares no `secretOutputs` and only declared ones are redacted (`engine/apply.ts:212`); declaring it is [engine-credential-lifecycle](./engine-credential-lifecycle.md)'s.
- `zbc secret get` reads `secrets.yaml`; outputs are per-run and never persisted (`commands/secret.ts:109`).
- An action returns nothing (`templates/infra/src/types.ts:8`, `:29`), and `zbc run` takes no arguments beyond the action's name and `--yes` (`commands/run.ts:20-36`). turso declares no `actions`.

The change has two parts, and only the first is turso's:

1. **In turso:** issue a credential without converging, with an `authorization` (read-only for a dry run) and an expiry. The module always asks for `full-access` and passes no expiry (`turso/index.ts:166-168`), and every apply mints another without revoking the last.
2. **Into one process's environment:** a command that runs another with the credential in its environment, a CLI surface in [cli-gaps](./cli-gaps.md).

Open: whether zbc, which other companies run against their own production, should own an operator path to a module's credential at all.

## Carried by other cases

- closed by #193: `zbc destroy production` reaching a production database, by `retain: true` on the instance ([d1](./d1.md)). Opt-in: `turso`'s `destroy` is unchanged (`turso/index.ts:200-212`), and foothill-metabolic's `leads` instance has no guard, which its copy-mode engine could not express ([r2](./r2.md)).
- `destroy` logs every failed delete as "not found — skipping" (`turso/index.ts:209-211`): [engine-undeclared-state](./engine-undeclared-state.md).
- A local database per worktree (`turso dev`): [cli-gaps](./cli-gaps.md).

## Evidence

Consumer paths are relative to `.consumer-survey/repos/foothill-metabolic/`.

- **foothill-metabolic** (copy mode, no stamp; `turso` stale): `packages/infra/modules/turso/index.ts:72-75` (a full-access token each apply), `:80-95` (the `migrationsDir` branch, success line at `:95`); `packages/infra/environments/production/turso.ts:3-10`. Guard: `packages/foothill-metabolic/src/lib/schema.migration.test.ts:55-75` (the incident in its comment, `:55-61`), `packages/foothill-metabolic/package.json:15`, `.github/workflows/test.yml:8-11`, `:38-39`; journal `packages/foothill-metabolic/drizzle/meta/_journal.json` (entries 0002, 0008, 0009 and 0010 hold whole-second values). Backfill: `packages/foothill-metabolic/scripts/backfill-rmr.ts:6-7`, `:12-16`, `:57-60`. CI applies the Worker that imports `leads`: `.github/workflows/production.yml:33`, `packages/infra/environments/production/foothill-metabolic-cf.ts:47`.
- **Dependencies** (carried from the last run, not reopened): drizzle-orm's libsql migrator compares each entry's `when` with the latest recorded one; `@tursodatabase/api` 2.0.5 takes `authorization` and `expiration` on `createToken` and offers only a database-wide `rotateTokens`.
- **main** (`a38b837`), under `packages/cli/`: `templates/infra/modules/turso/index.ts`, `src/index.ts`, `src/commands/{apply,secret,run}.ts`, `src/engine/apply.ts`, `templates/infra/src/types.ts`, `plugin/skills/zbc/modules.md`. `turso/` is unchanged since the last run.
