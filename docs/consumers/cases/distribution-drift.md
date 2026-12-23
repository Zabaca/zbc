# distribution-drift: product

**Consumers:** agent-lab, cedarpad, ceo, claude-mitm-proxy, croft, crux, employee-hr, foothill-metabolic, games, leeandco, lofi, lov, parley, qom, radiolo, railmid, splown, varnick-app, web, youbuzz; frozen at 2026-10-19: foundry, varnick; history: stiqr (shut down 2026-12-07)  ·  **Deployed in production by:** every live consumer declares production; claude-mitm-proxy's is frozen pending teardown.

A consumer runs two things that version independently: the CLI's engine, and
the tree it vendored (`vendor/zbc/`, or `packages/infra/{src,modules}` in copy
mode). The headline gap of the last run, a copy-mode `zbc update` that
overwrote and deleted a consumer's work, is closed. What is left is that the
two halves still drift with nothing but a warning.

## What they needed

- **A config key the CLI reads and the vendored type knows.** Twelve consumers
  set `keyBroker` over an engine whose `ZbcConfig` lacks it or lacks
  `rootToken`. At run time nothing fails, on engines as old as 0.19.0. In
  TypeScript the literal is refused. It stopped one of them: games' release
  check.
- **The CLI pinned to the vendored vintage.** Four pin it exactly in
  `package.json` (cedarpad, ceo, parley, splown), two in a command string
  (agent-lab, games). Thirteen run whatever npm serves that day. youbuzz runs
  its own CLI.
- **A subtree that can still be pulled after a squash-merged pull request.**
  cedarpad's could not, and was removed and added again. railmid forbids squash
  merges for those pull requests in its own guide.
- **A vendored tree that finds its dependencies.** agent-lab (hoisted linker),
  railmid (`zod` and `wrangler` at the root) and ceo (`vendor/zbc` as a
  workspace member) each worked round it differently.
- **A second engine reached by `update`.** leeandco keeps an old copied engine
  with ten modules for its site and an unedited subtree for its `space`.
- **To hear that a gap has closed.** Three keep a workaround, or hold back an
  update, for a reason a release removed: qom (update "would overwrite" its `cloudflare-email`), splown ("do
  not run `zbc update`"), radiolo (the d1 module "keeps no migration ledger").

## The interface, from the implementations

**The untyped key**, three spellings: the key typed by hand into the engine's
`config.ts` (employee-hr, leeandco, lov, qom, splown; radiolo copied the later
file into its subtree); the config held in a constant, to be inlined after an
update (games, lofi, railmid, web); the literal left failing, unseen because no
`tsconfig` covers `zbc.config.ts` (claude-mitm-proxy, croft). The edit has a
cost in one place: employee-hr's file matches no revision zbc shipped, so
`zbc update` stops there. The other hand-typed files count as zbc's own.

**The pin.** cedarpad's check still refuses where main warns, and now reads
main's stamp instead of its own file. games' pin and its engine are eleven minor
versions apart (0.33.0 over 0.22.0), with nothing comparing them.

**The fork that stays.** `update` now keeps an edited module whole: crux `d1`;
employee-hr, parley and splown `cloudflare`; foothill-metabolic `cloudflare`
and `d1`; qom `d1` and `cloudflare-email`; web `d1`. Each stays at its vintage
and takes no later fix. splown's infra was copied from ceo, not from zbc, so
its fork is ceo's lineage and it has no stamp.

## What it takes upstream

1. **Say which feature the engine is too old for.** `ZbcConfig` lives in the
   vendored engine (`templates/infra/src/config.ts:1-22`) and its reader in the
   CLI, which checks nothing (`utils/load-config.ts:12-22`). `apply` prints the
   general "engine is behind" (`utils/vendor-stamp.ts:338-346`). The changelog
   goes from 0.30.2 to 0.36.0 with no entry between (`CHANGELOG.md:8, 69`), so
   the key, added in 0.31.0 and 0.33.0, is announced nowhere. The next key will
   repeat this.
2. **Pin, and an opt-in refusal.** The scaffold's `package.json` names no
   `@zabaca/zbc`, and its workflows run it unpinned
   (`templates/workflows/production.yml:30`, `preview.yml:43, 90`). `apply`
   never refuses (`utils/vendor-stamp.ts:276-278`); only `zbc run` does, under
   an older CLI (`:364-377`).
3. **Compare content, not version strings.** The stamp records the new CLI
   version for the whole tree even when modules were kept
   (`commands/update.ts:217`). The prefix audit runs only after a pull and
   compares paths (`utils/vendor-audit.ts:61-66`), so radiolo's edited engine
   file is not named. The fingerprints copy mode uses could answer both.
4. **Name the squash merge.** `update` prints git's own error and exits
   (`commands/update.ts:230-235`); the re-add command is printed only when the
   prefix is empty (`:125-138`). No document says a squash merge drops the
   trailers. varnick (frozen, a hand copy) met the same error.
5. **Finish the copy-mode refresh.** A missing library is named, not installed
   (`commands/update.ts:212-216`). `zbc add` keeps an existing engine file
   (`commands/add.ts:322-333`), while `cloudflare-access` and
   `cloudflare-stored-token` import `assertCanStore`, which older copies lack
   (employee-hr, lov, qom, varnick-app). Read from code, not run. leeandco met
   this skew with `r2`; its infra typecheck is red and out of CI.
6. **Reach a copy beside a subtree.** With `vendor/zbc/src` present, `update`
   only pulls the subtree (`utils/subtree.ts:22-24`).
7. **Scaffold fit.** Nothing adds `vendor/zbc` to the workspaces
   (`templates/root/package.json:5`); only the README's quickstart writes the
   hoisted linker (`README.md:23`). The infra `tsconfig` extends the root one
   (`templates/infra/tsconfig.json:2`), which in an older repo is the product's
   own: parley added a base file. `packages/infra` is fixed
   (`utils/copy-refresh.ts:204`, `commands/secret.ts:505`).
8. **Names in the templates.** Five comments name consumers or a private repo;
   parley, which is public, reworded them, and an update puts four back because
   the fingerprint ignores comments.

Smaller, still open: copy mode is `init`'s default (`commands/init.ts:99-104,
280`); a subfolder project is told `vendor/zbc/`
(`utils/vendor-stamp.ts:302-350`); the "declares none" hint names
`vendor/zbc/src` in copy mode too (`engine/actions.ts:97-102`); a retired
built-in is skipped unnamed (`utils/copy-refresh.ts:259-260`; youbuzz's
`vercel` is [single-consumer-modules](./single-consumer-modules.md)'s).

## Closed since the last run

- **#235**, copy-mode `update` keeps edited modules and own files, stops on an
  edited engine, names a missing library. Taken by web; crux,
  foothill-metabolic and qom would benefit and have not run it.
- **#318**, an undeclared config key is refused, not stripped; **#250**,
  `zbc list --check` reports it first (used by leeandco).
- **#247**, the keys railmid's in-prefix forks carried. railmid dropped all
  four forks and is unedited at 0.30.2.
- **#308** (ADR-0025), where an edit goes, and a stamp on copied app templates.
- **#253**, `zbc run` refused under a CLI older than the engine.
- ceo moved from copy mode to a subtree at 0.33.0; cedarpad from 0.12.0 to
  0.33.0; claude-mitm-proxy gained a stamp at 0.32.1.

## Evidence

Main is d450030 (CLI 0.36.0). Main paths are under `packages/cli/`
(`commands/`, `engine/` and `utils/` in `src/`); `README.md` is the repo
root's. Consumer paths are relative to each checkout; stamps are
`.zbc-vendor.json`. "Update would" comes from running main's own fingerprint or
refresh over a scratch copy; no consumer's repo was updated.

**Vintage**

| consumer | mode | engine | CLI that applies | update would |
|---|---|---|---|---|
| agent-lab | subtree | 0.23.0, unedited | `@0.23.0` inline, `tools/data/cli.ts:37`; unpinned in docs | pull |
| cedarpad | subtree | 0.33.0, unedited | exact 0.33.0, gated | pull |
| ceo | subtree | 0.33.0, unedited; `cloudflare` and `cloudflare-tunnel` forked outside the prefix | exact 0.33.0, `package.json:19` | pull |
| claude-mitm-proxy | subtree | 0.32.1, unedited | unpinned, `AGENTS.md:176` | pull |
| croft | subtree | 0.19.0 tree under a 0.21.1 stamp | unpinned | pull |
| crux | copy, no stamp | July engine | unpinned, `package.json:23` | keep `d1`; name `cloudflare-api` |
| employee-hr | copy | 0.23.1, `config.ts` edited | unpinned, `AGENTS.md:54-55` | stop |
| foothill-metabolic | copy, no stamp | four-file engine | unpinned, `.github/workflows/production.yml:33` | keep `cloudflare`, `d1` |
| games | subtree | 0.22.0, `d1` from 0.23.0 | `@0.33.0`, `scripts/release.mjs:33` | pull |
| leeandco | copy and subtree | old copy; subtree 0.30.2, unedited | unpinned, `CLAUDE.md:30` | pull the subtree only |
| lofi | subtree | 0.22.0, unedited | unpinned, `.github/workflows/production.yml:28` | pull |
| lov | copy | 0.23.1, `config.ts` as a later revision | unpinned, `package.json:11` | replace all but its own two |
| parley | copy | 0.36.0 | exact 0.36.0, `package.json:17` | keep `cloudflare` |
| qom | copy | 0.16.0 | unpinned, `README.md:15` | keep `d1`, `cloudflare-email`; all twelve instances then load |
| radiolo | subtree | 0.30.2 plus 0.33.0's `config.ts` | unpinned, `CLAUDE.md:29` | pull |
| railmid | subtree | 0.30.2, unedited | unpinned, `README.md:2836` | pull |
| splown | copy of ceo's, no stamp | current but for `config.ts` | exact 0.33.0, `package.json:23` | keep `cloudflare` |
| varnick-app | copy, under `deploy/` | 0.23.1, unedited | unpinned, `site/README.md:14` | replace all |
| web | copy | 0.30.2 | unpinned, `README.md:149` | keep `d1` |
| youbuzz | its own originals | its own | its own CLI, `.github/workflows/production.yml:31` | not applicable |
| foundry (frozen) | subtree | 0.12.0 | 0.7.0, pinned apart on purpose | |
| varnick (frozen) | hand copy | 0.10.2 | none | fail in git |

**The untyped key**

- Hand-typed: `packages/infra/src/config.ts:4` in employee-hr, leeandco, lov,
  qom and splown (stiqr did the same before its shutdown); radiolo
  `vendor/zbc/src/config.ts`.
- Constant: `zbc.config.ts:3-18` in games, lofi, railmid, web.
- Literal: croft `zbc.config.ts:10`, claude-mitm-proxy `zbc.config.ts:12`; both
  give TS2353 when checked alone.
- games: the failing gate is `vp check` (`scripts/release.mjs:45`,
  `vite.config.ts:18-22`).
- The scaffold's own `tsconfig` files do not cover `zbc.config.ts` either
  (`templates/root/tsconfig.json`, `templates/infra/tsconfig.json`).

**Pin and pull**

- cedarpad: `packages/infra/check-zbc-pin.ts:10-14` ("decided by the clock"),
  `:53-62` (reads the stamp), `:81-118` (refusals); `package.json:12, 17`. The
  re-add is recorded in its history, 2026-12-07.
- railmid: `CLAUDE.md:432-437`. agent-lab: `bunfig.toml:1-3`. ceo:
  `package.json:7`, `scripts/run-workspaces.ts:34-38`.

**Stale reasons, second engine, scaffold**

- qom `CLAUDE.md:87-91`; splown `CLAUDE.md:39`; radiolo
  `packages/infra/scripts/with-client-d1-token.ts:9-12`.
- leeandco: `packages/infra/space/modules.ts:1-6`;
  `packages/infra/modules/r2/index.ts:79-86`; `.github/workflows/ci.yml:1-4`.
- parley: `packages/infra/tsconfig.base.json`. Main's five comments:
  `templates/infra/src/types.ts:14, 71, 256`, `context.ts:93`,
  `templates/infra/modules/cloudflare/index.ts:64`.

**Vendored, not taken** (each is told in its module's case)

- cedarpad: `d1`, `bindings`, `deployCheck`, `pruneCustomDomains`,
  `cloudflare-stored-token`.
- ceo: `cloudflare-tunnel`, `cloudflare-token`, `cloudflare-stored-token`,
  `deployCheck`.
- railmid: `serviceTokenClientId`, `wranglerWorkdir`, `deployCheck`,
  `cloudflare-stored-token`, a zone by id.
- radiolo: `migrationsDir`, `retain`, `serviceTokenClientId`, a zone by id.
- leeandco (`space` only): `cloudflare-stored-token`, `secretEnvironment`.
- parley and splown: `retain`.
