# distribution-drift — product

**Consumers:** agent-lab, cedarpad, ceo, claude-mitm-proxy, croft, crux, employee-hr, foothill-metabolic, games, leeandco, lofi, lov, qom, radiolo, railmid, stiqr, varnick-app, web, youbuzz, and foundry and varnick (frozen at 2026-10-19)  ·  **Deployed in production by:** all declare production except varnick (never run). Applied: ceo, foothill-metabolic (CI), agent-lab. Unapplied: lofi.

A consumer runs two things that "version independently" (`resolve.ts:85`):
the CLI's engine and the tree it vendored (`vendor/zbc/`, or
`packages/infra/{src,modules}` in copy mode).

## What they needed

- **A copy-mode `zbc update` that leaves a tree that loads and keeps what
  they wrote.** Every copy-mode apply recommends it
  (`vendor-stamp.ts:225-235`). Read from main's code, not run: in
  foothill-metabolic and crux it re-lays modules that import
  `../cloudflare-api` without installing it, and discovery imports every
  instance file first (`engine/apply.ts:188`, `discover.ts:31`). It picks
  modules by directory name, and ten such directories in seven consumers are
  not the built-in. It deletes ceo's seven own files in `packages/infra/src/`.
  It swaps foothill-metabolic's cloudflare copy, whose instances rely on an
  implicit import sync main dropped: applies still succeed, five worker
  secrets stop refreshing, and the Google key the Worker holds is pruned five
  production applies later.
- **The CLI pinned to the vendored vintage, and a refusal when they
  disagree.** cedarpad built it. games pins in a release-script string,
  agent-lab in one inline call; foundry (frozen) pinned the two apart on
  purpose. The other fifteen readable consumers run npm's latest over
  whatever they vendored, as main's scaffold does.
- **Somewhere for their own changes.** railmid edits inside the prefix: three
  modules changed, two added, declared in production. leeandco keeps two
  engines, a copy-mode tree for production and preview and an unedited
  subtree for `space` only, because the newer `cloudflare-access` would drop
  a key production declares
  ([cloudflare-access](./cloudflare-access.md)). ceo and employee-hr edit
  copied modules in place. qom, web and employee-hr each copied a module from
  another consumer whose copy was ahead of zbc's.
- **A vendored tree that resolves its dependencies.** agent-lab (a hoisted
  linker) and railmid (`zod` as a root devDependency) separately work around
  `vendor/zbc` not being a workspace member.
- **A project root below the repo root.** varnick-app put zbc in `deploy/` by
  hand: `packages/` is its Swift `Packages/` on a case-insensitive volume.
- **A retired module to keep working, or to be told it won't.** youbuzz, the
  repo zbc was extracted from, still wires `vercel` into production through
  its own CLI; ceo keeps dead copies of `vercel` and `turso`.

`space`, the first vendored app, shows none of this: ceo and leeandco vendor
it unedited, their glue outside the prefix.

## The interface, from 2 implementations

cedarpad and games pin the applying CLI; main's stamp is a third design.

- **Where they agree:** one exact version, equal to the vendored tag, in the
  repo.
- **Where they disagree:** a refusal, also when the record is missing
  (cedarpad); a string nothing checks (games); a warning, "never fatal"
  (main, `vendor-stamp.ts:194-195`). The record is `vendor/zbc/VENDORING.md`
  (cedarpad) or a root `.zbc-vendor.json` (main). cedarpad's guard compares
  two declarations and reads neither the tree nor the running CLI.

## What it takes upstream

### 1. Copy-mode `zbc update`

`copy-refresh.ts` reads only npm dependencies from a manifest (`:98-111`),
picks built-ins by directory name (`:158-175`) and deletes anything under
`src/` the templates lack (`:84-88, 146`). Three changes: walk each manifest's
`modules` as `zbc add` does (`add.ts:214-225`; `update` names only npm
packages, `update.ts:147-153`); refresh a same-named directory only when it
carries `zbc add`'s `registry.json` marker (`add.ts:245, 273-276`); and name
files in `src/` the CLI never shipped before deleting them.
`update-copy.test.ts` covers none. A marked fork is still re-laid whole,
behind only the clean-tree check (`update.ts:136`) and "review the diff"
(`:157`), and a plain `z.object` schema then strips its extra keys silently
(`cloudflare/index.ts:456`, `engine/apply.ts:60`): `access` or `d1Databases`
in thirty ceo and employee-hr production files. qom's `CLAUDE.md` believes
`update` leaves its unmarked `d1` alone.

Copy mode is still `init`'s default (`init.ts:99-104, 276`; ADR-0005
`:18-20` rejects it "as the default"). qom, lov, employee-hr and varnick-app
took it after subtree became the standard; none says why. leeandco's copy tree is out of reach: with `vendor/zbc/src`
present, `update` only pulls the subtree (`subtree.ts:22-24`,
`update.ts:103`).

### 2. Engine and vintage

- **The comparison** is of version strings (`vendor-stamp.ts:250-254`), made
  only in `apply` (`commands/apply.ts:43`). It cannot see qom's module hand-copied
  from 0.22.0 under a 0.16.0 stamp, or leeandco's second engine, and it reads
  croft's pair, CLI 0.21.1 over core v0.19.0, as one number. Comparing
  content with the running CLI's templates would answer all three, with an
  opt-in refusal like `update --strict` (`update.ts:49-53`) for cedarpad.
- **The scaffold pins nothing.** `templates/root/package.json` has no
  `@zabaca/zbc`; `templates/workflows/production.yml:28`, `preview.yml:41, 86`
  and `templates/CLAUDE.md:23-28` run it unpinned.
- **The record.** `update` writes only `.zbc-vendor.json`
  (`update.ts:174-179`), never cedarpad's file; the README in every prefix
  teaches a raw `git subtree pull` (`templates/infra/README.md:24-28`) that
  writes neither.
- **Declarations an old `defineModule` drops.** One older than 0.16.0
  carries no `ready` (`engine/readiness.ts:113-114`), `secretOutputs`
  (`engine/secret-outputs.ts:198`) or `actions`, whose hint names
  `vendor/zbc/src` even in copy mode (`engine/actions.ts:88-93`). `retain` is
  a fourth: the new `defineModule` omits `destroy`
  (`templates/infra/src/define-module.ts:103-125`), so an old one keeps it
  (read from code, not run). `zbc add` keeps an existing `define-module.ts`
  (`add.ts:256-267`).
- **Tags.** Nine npm versions before 0.21.1 have no zbc-core tag, so `init
  --subtree` and `update` on one fail without `--core-ref` (`init.ts:167`,
  `update.ts:166`).
- **A subfolder project** is told about the constant `vendor/zbc/`
  (`vendor-stamp.ts:219, 242, 259, 267`), not its derived prefix.
- **A hand copy** (varnick, frozen) is taken for a subtree and fails in git.
  `subtreeSplitCommit` (`subtree.ts:117-126`) can tell, but only vendored
  apps call it (`vendored-app.ts:334`).

### 3. Edits, workspace and layout

- **Edits in the prefix.** The audit runs only after a successful pull
  (`update.ts:169-185`), compares paths, not content, and skips tests
  (`vendor-audit.ts:61-66`). A pull into railmid's prefix must merge six
  edited files and meets add/add on `d1`; resolving toward upstream drops
  `d1Bindings`, `pruneCustomDomains` and r2's `lifecycle`, which main's
  schemas lack (`r2/index.ts:32-43`). `zbc update space` names files that
  differ from the commit pulled; the engine prefix has no such check.
- **Where an edit goes** is undecided. ADR-0005 calls modules
  "consumer-editable" (`:21-23`), contributed by `subtree push` (`:11`);
  `templates/infra/README.md` says to open a zbc-core PR (`:30-38`) and not
  to (`:5-7`); ADR-0005 closes them "on principle" (`:35-36`);
  `templates/CLAUDE.md:15` forbids own files under the prefix.
- **Workspace.** The scaffold's workspaces are `["packages/*"]`
  (`templates/root/package.json:5`); nothing adds `vendor/zbc`. Unrun:
  whether a fresh 0.26.0 subtree project resolves `zod`.
- **Layout.** `packages/infra` is fixed (`copy-refresh.ts:132`,
  `secret.ts:337`, `add.ts:426`, `init.ts:219`); `defineConfig` has no key
  for it (`templates/infra/src/config.ts:6-8`).

### 4. Retired built-ins

`vercel` is nowhere under `packages/cli`; `inbox` left in 0.25.0 "with no
alias" (`CHANGELOG.md:27-29`). Copy-mode refresh skips a retired module
(`copy-refresh.ts:169`) while replacing the `src/` it was written against, and
nothing names one. Open: whether a Vercel deploy returns (one lineage, one
dormant consumer).

## Closed since the last run

- Closed by #215: `init --dir` and a derived prefix, varnick-app's layout.
- Partly by #194: the history reader and content audit above, apps only.

## Evidence

Main is at a38b837 (CLI 0.26.0). Main paths are under `packages/cli/`
(`src/commands/`, `src/engine/`, `src/utils/`; modules in
`templates/infra/modules/`); ADR-0005 is
`docs/adr/0005-subtree-distribution-zbc-core.md`. Consumer paths are relative
to each checkout. Stamps are `.zbc-vendor.json`.

**Vintage**

| consumer | mode | vendored | stamp | CLI that applies |
|---|---|---|---|---|
| agent-lab | subtree | v0.23.0, unedited | 0.23.0 | unpinned in docs; `@0.23.0` inline, `tools/data/cli.ts:33` |
| cedarpad | subtree | v0.12.0, plus `VENDORING.md` | none | exact `0.12.0`, `package.json:17`, gated |
| ceo | copy | engine current; comment punctuation rewritten | apps only | unpinned, `CLAUDE.md:28` |
| claude-mitm-proxy | subtree | before `bindings` | none | unpinned, `AGENTS.md:33` |
| croft | subtree | v0.19.0, the tree 0.21.1 shipped | 0.21.1 / v0.19.0 | unpinned |
| crux | copy | 87-line engine | none | unpinned, `package.json:23` |
| employee-hr | copy | 0.23.1; `cloudflare` forked in place | 0.23.1 | unpinned |
| foothill-metabolic | copy | four-file engine, no `cloudflare-api` | none | unpinned, `.github/workflows/production.yml:33` |
| games | subtree | v0.22.0 | 0.22.0 | `@0.22.0`, `scripts/release.mjs:33`, `README.md:180` |
| leeandco | copy and subtree | old copy engine; `vendor/zbc` v0.25.0, unedited | subtree 0.25.0 | unpinned, `CLAUDE.md:30` |
| lofi | subtree | v0.22.0 | 0.22.0 | unpinned, `.github/workflows/production.yml:28` |
| lov | copy | 0.23.1 | 0.23.1 | unpinned |
| qom | copy | 0.16.0 engine, one module from 0.22.0 | 0.16.0 | unpinned, `README.md:15` |
| radiolo | subtree | v0.24.0 | 0.24.0 | unpinned |
| railmid | subtree | upstream c96dd45 plus 13 files | none | unpinned, `.claude/skills/release/SKILL.md:298` |
| stiqr | copy | four-file engine | none | unpinned, `README.md:192` |
| varnick-app | copy, under `deploy/` | 0.23.1 | 0.23.1 | unpinned, `site/README.md:14` |
| web | copy | four-file engine | none | unpinned, `README.md:149` |
| foundry (frozen at 2026-10-19) | subtree | zbc-core-v0.12.0 | none | 0.7.0, `package.json:33` |
| varnick (frozen at 2026-10-19) | hand copy | v0.10.2 | none | none (no `zbc.config.ts`) |

Vendored versions not stamped in the checkout are from this run's reports.
No `package.json` but cedarpad's and foundry's names `@zabaca/zbc`.

**Copy-mode update**

- foothill-metabolic: `packages/infra/modules/` holds `cloudflare` and `d1`
  with no `registry.json`, `cloudflare-email`, `r2` and `turso` with one, and
  no `cloudflare-api`; the package is still named `@ceo/infra`
  (`packages/infra/package.json:2`). Implicit sync:
  `packages/infra/modules/cloudflare/index.ts:203-210`; relied on at
  `packages/infra/environments/production/foothill-metabolic-cf.ts:29-33, 47`;
  the key prune at `packages/infra/modules/gcp/index.ts:91, 140`. Applied
  (CI).
- crux: `packages/infra/modules/d1` with no marker, no `cloudflare-api`.
- ceo: `packages/infra/src/` holds `private-names.ts`, `sandbox-zone.ts`,
  `sops-names.ts`, `space-modules.ts`, `space-production.ts`,
  `space-production-settings.ts` and `transfer.ts` beside the engine's six;
  `packages/infra/modules/cloudflare/` has no `registry.json`; `turso/` and
  `vercel/` have no instance; `cloudflare-email` is behind main with three
  production instances (e.g. `mail-email.ts`, `roamside-email.ts`).
- Unmarked same-named directories: ceo `cloudflare`; crux `d1`;
  foothill-metabolic `cloudflare`, `d1`; leeandco `cloudflare-access`,
  `cloudflare-zone`, `d1`; qom `d1`; web `d1`; youbuzz `turso`.
- Marked forks: employee-hr `packages/infra/modules/cloudflare/index.ts:57-60`
  (ported from ceo's), keys at `:79, 84` of its Worker's instance file under
  `packages/infra/environments/production/`; qom
  `cloudflare-email` (from leeandco's, `CLAUDE.md:87-91`;
  `packages/infra/modules/d1/index.ts:12`); web `cloudflare-email`, a copy of
  foothill-metabolic's "because the version `zbc add` fetches targets a newer
  engine" (`packages/infra/environments/production/web-email.ts:21-24`).
- leeandco: `packages/infra/src/types.ts:7-11` (the old `ApplyContext`);
  `packages/infra/src/context.ts:19-24` (a file `zbc add` wrote against newer
  types, trimmed by hand); `packages/infra/space/modules.ts:1-6`;
  `docs/runbooks/space-install.md:10` ("no longer refreshes
  `packages/infra/`").
- lov: `CLAUDE.md:29-31` is the only mention of the two modes.
- main: `r2/index.ts:3`, `d1/index.ts:8` and `cloudflare-email/index.ts:4`
  import `../cloudflare-api`; each `registry.json:3` lists it in `modules`.

**Engine and vintage**

- cedarpad: `package.json:12, 17`; `packages/infra/check-zbc-pin.ts:12`
  ("decided by the clock"), `:46-54` (the tag read from prose), `:82, 100-118`
  (the refusals); `vendor/zbc/VENDORING.md:4, 28`;
  `packages/canvas/scripts/deploy.sh:134-142`. A bare `zbc apply` skips the
  guard.
- games: `scripts/release.mjs:31-33`.
- croft: stamp `cliVersion` 0.21.1, `coreRef` zbc-core-v0.19.0.
- foundry (frozen at 2026-10-19): `CLAUDE.md:183-193, 202-204`, where bumping
  the engine "is a separate decision".
- varnick (frozen at 2026-10-19): `README.md:50-55`. Without a `zbc.config.ts`
  every command stops at `find-project-root.ts:14`; with one, `update` dies on
  git's `can't squash-merge: 'vendor/zbc' was never added` and `init
  --subtree` on `prefix 'vendor/zbc' already exists`. The conversion is `git
  rm -r vendor/zbc`, commit, `git subtree add … --squash`.
- Untagged npm versions: 0.16.1–0.16.4, 0.17.0, 0.18.0, 0.19.1, 0.20.0,
  0.21.0 (`git ls-remote --tags` of zbc-core).
- zbc-core is published only by `/release`
  (`.github/workflows/publish-core.yml:7-14`).

**Edits, workspace and layout**

- railmid: under `vendor/zbc/modules/`, edited `cloudflare/{index.ts,
  index.test.ts}`, `cloudflare-email/{index.ts,index.test.ts}`,
  `r2/{index.ts,registry.json}`; added `r2/index.test.ts`, `d1/` and
  `cloudflare-redirect/` (three files each). Production keys:
  `packages/infra/environments/production/railmid.ts:149-150`,
  `railmid-tapes.ts:45`. `CLAUDE.md:432-433` (`zod` at the root);
  `vendor/zbc/package.json:2` (the unrendered template name). Capabilities:
  [cloudflare](./cloudflare.md), [cloudflare-email](./cloudflare-email.md),
  [d1](./d1.md), [r2](./r2.md), [cloudflare-redirect](./cloudflare-redirect.md).
- agent-lab: `bunfig.toml:1-3, 5-8`.
- varnick-app: `site/README.md:22-24`; `deploy/.zbc-vendor.json`. Declared in
  production.
- `space`: ceo's stamp pins `ref: main`; `CLAUDE.md:24` forbids edits; applied
  by hand, never by CI (`.github/workflows/production.yml:204`). leeandco's
  stamp pins `ref: main`; glue in `packages/infra/space/`. Why the kit needs
  one file per instance is [engine-apply-scope](./engine-apply-scope.md)'s.
- A closed gap a vintage hides is told where it belongs: [d1](./d1.md)
  (radiolo, cedarpad), [cloudflare-token](./cloudflare-token.md) (lov).

**Retired built-ins**

- youbuzz (carried from the last run; its clone ends in April 2026):
  `packages/infra/environments/production/web.ts:4-18`;
  `.github/workflows/production.yml:31` runs `packages/cli/src/index.ts`;
  `packages/infra/modules/turso/` has no `registry.json`. zbc's first commit,
  42de911, extracted the CLI, `turso` and `vercel` from it; feee322 deleted
  `vercel` (last shipped in 0.4.0).
- ceo: `packages/infra/modules/vercel/{index.ts,registry.json}`.
