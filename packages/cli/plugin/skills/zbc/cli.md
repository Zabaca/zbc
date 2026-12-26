# zbc CLI reference

Run as `bunx @zabaca/zbc <command>`. Every command finds the project root by
walking up to `zbc.config.ts`, and every `<env>` must be listed in that file's
`environments`.

## Scaffold and vendor

```bash
zbc init [project] [--dir <path>] [--ci github] [--subtree] [--no-sops] [--claude | --no-claude] [--core-url <url>] [--core-ref <ref>]
```

The one-time scaffold: `zbc.config.ts`, `.sops.yaml`, `packages/infra/` with
`environments/production` and `environments/preview`, a `CLAUDE.md` with a
`docs/agents/domain.md` (the glossary and decision-record habit), and, with
`--ci github`, `preview.yml` and `production.yml`. Every file is skip-if-exists.
The running CLI's version is pinned in `package.json` and in every workflow call.
`--subtree` (the standard) first runs `git subtree add --squash` of
Zabaca/zbc-core at `vendor/zbc`, pinned to the tag `zbc-core-v<cli version>`, so
the tree must be clean. It also writes `.zbc-vendor.json`. The project folder
needs either no `package.json` or a Bun workspace.

A repo that is not a Bun workspace (a pnpm monorepo, say) puts the project in a
folder of its own: `zbc init <name> --subtree --dir deploy/zbc`, or the same
from inside that folder. Everything is written there, as if run from inside it,
and `bun add`/`bun install` stay there too, so the host's root `package.json`,
lockfile and `node_modules` are untouched. The engine is at
`deploy/zbc/vendor/zbc`: every subtree command derives the prefix git sees from
the project root, so `add` and `update` need no flag. `--ci github` writes the
workflows to the repo's top-level `.github/workflows/` with
`working-directory: deploy/zbc`. Init warns when the folder falls under the
host's `workspaces` or `pnpm-workspace.yaml` globs.

`.claude/settings.json` is written by default only for a greenfield project at
the repo top level. In a Bun-workspace repo, a subfolder or a repo that already
has `.claude/`, it is skipped unless `--claude` is passed. `--no-claude` skips it
everywhere.

```bash
zbc add <name> [--env production] [--account-id <id>] [--no-prompt]
```

Brings in a built-in module, library or app template. Required libraries are
installed first. It prints the secrets the module reads, the provider signup and
token URLs, and setup instructions. Afterwards it collects any missing
registry-declared secrets through a Secret Request, unless `--no-prompt` is
given or no relay exists. For an app template it copies the package to `packages/<name>/`,
records where the copy came from under `templates` in `.zbc-vendor.json` (the CLI
version, the commit of the templates when the CLI knows it, and the folder), and
runs `bun install`. Commit the stamp with the copy. With `--account-id` it generates the app's instance file
when the app declares one.

```bash
zbc add --list
```

Lists every module, app and library `zbc add` accepts, one line each: its name, its
kind and the first sentence of its `registry.json` description. In a project with a
vendored engine it reads `vendor/zbc/modules/` first, as `zbc add` does; outside a
project it lists the CLI's bundled templates.

```bash
zbc update [--strict] [--core-url <url>] [--core-ref <ref>]
zbc update [--overwrite-engine-edits] [--overwrite-edits] [--overwrite-module <name>[,<name>]]   # copy mode
```

Brings the project up to the running CLI's version. It needs a clean tree, ends
with one report (changed, kept, to do by hand, behaviour changes to read), loads
every environment with `zbc list <env> --check`, and on a failure leaves the tree
as it was. Read the report to the user and do its by-hand steps in order; the
last look before an apply is `zbc plan <env>`, which applies nothing.

To move to a newer version, name it: `bunx @zabaca/zbc@latest update`. A bare
`bunx @zabaca/zbc update` in a project that pins the CLI runs the pinned one and
changes nothing.

- **Both modes**: exact `@zabaca/zbc` pins in `package.json`, and the `bunx`,
  `bun x`, `npx` and `dlx` calls in workflows and local actions that name no
  version, an exact one or `latest`, move forward to the new version. A newer
  pin, a range, a link and the CLI named elsewhere are listed, not rewritten,
  as is a deploy that floats. With more than one zbc project in the repository,
  a call moves only when its folder is certain (a literal `working-directory`,
  `cd` or `--cwd`). A CLI older than the engine, or a tag
  older than the last one pulled, is refused unless `--core-ref` is given. A test
  of the project's own that quotes a rewritten workflow call is listed: update
  what it expects.
- **It does not start** on a dirty tree, during a git operation, or over changed
  files marked assume-unchanged or skip-worktree. After a killed run it prints
  the command back, on the branch the run started on: show it to the user rather
  than running a `git reset` or a `git merge --abort`.
- **Subtree mode**: runs `git subtree pull --squash` to the zbc-core tag
  matching this CLI and rewrites `.zbc-vendor.json`. It relinks a subtree whose
  squash commit a squash-merged pull request dropped, and replaces a conflicted
  file that is byte for byte an older published one. A conflict with the
  project's own edit is undone, with the `git subtree pull` command that leaves
  it to resolve by hand. `--strict` fails on a file under `vendor/zbc/` that
  zbc-core does not ship. A copied engine at `packages/infra/src` beside the
  subtree is refreshed as in copy mode.
- **Copy mode**: re-copies `packages/infra/src/` and the built-in modules the
  project already has, adds a library one of them now imports, and deletes files
  of zbc's that are no longer shipped. It replaces only a file some version of
  zbc shipped, or a formatter's rewriting of one; comments and string contents
  count:
  - A module under a built-in's name that the project wrote or edited is kept
    whole and printed as `keep`. It stays at its vintage.
  - An edited file in `packages/infra/src/` stops the update with nothing
    changed. Move the edit out of that folder, or pass
    `--overwrite-engine-edits` to take zbc's engine. A `config.ts` that only
    types a key the new one declares is replaced without it.
  - `--overwrite-edits` replaces edited engine files and kept modules alike.
  - `--overwrite-module r2,d1` replaces only the kept modules named, and leaves the engine and the other kept modules alone.
  - A file of the project's own beside zbc's is never deleted; it is printed
    as `yours, left in place`.
  - It names, and does not install, npm dependencies a refreshed module needs.

`zbc add` in copy mode refuses a module the copied engine is too old to load,
before writing anything; run `zbc update` first.

## Converge

```bash
zbc plan <env> [instance] [--only a,b] [--json]
```

What an apply would do now, in apply's order: create, change (from, to),
delete, redeploy, keep, or can't tell. Differences are named first, apart from
what every apply does whatever the config says (a minted token rolled, a Worker
deployed again, its secrets uploaded again); a delete is a difference even when
every apply makes it. Where an apply would refuse or stop, the instance carries
`applyFails` (`summary.applyWouldFail` in `--json`). It applies nothing: while it plans,
requests only read, and starting a process (but for git's reads, below),
writing a file, opening a socket or ending the run is refused, while
`zbc.config.ts` and the instance files load too. A file may ask git, as it
loads, with `rev-parse`, `describe` (not `--dirty`) or `status --porcelain`:
`execFileSync`, `spawnSync` or `Bun.spawnSync` with an argument list, or
`execSync` with that one command and nothing else (no `;`, pipe, redirect or
`$`). One is refused where plan's answer might not be an apply's: a `GIT_`
variable that can change it, another `git` first on `PATH`, a failure in a
partial clone, or a `status` that would have to run a filter or enter a
submodule. Anything else that starts a process (`git log` and `git config`
too) belongs in a build command or a module's apply; a refusal there that a file swallows makes the whole plan "can't tell". A
file that cannot be loaded (one that lets such a refusal out, say) is named
first with its line and why, in `notLoaded` in `--json`: it is not planned and
the plan is "can't tell". The rest is planned as it loaded, and may differ where
it shares code with such a file, so never read its "nothing would change" as the
environment's. Before that, opening the
secrets may start `cloudflared` (a Key Broker sign-in) or the command in
`SOPS_AGE_KEY_CMD`. No secret value is printed (a plain name equal to one is
hidden too, and `--json` then says so in `redacted`). This guards against a module's mistake and is not a sandbox:
`Bun.fetch`, `Bun.WebView`, `@vercel/fetch` and native code are not held.

| Exit | Meaning |
| ---- | ------- |
| `0` | an apply would change nothing |
| `2` | it would do something: a difference, or only what every apply does |
| `3` | something could not be told, whatever else is listed |
| `1` | the plan did not run |

Read `3` before the list: the listed changes may not be all of them. To tell
the two kinds of `2` apart, read `result` in `--json` (`change` or
`every-apply`).

A module without a plan is "can't tell, an apply would run it": every built-in
but `cloudflare`, `cloudflare-zone`, `cloudflare-email`, `cloudflare-access`,
`cloudflare-token`, `cloudflare-stored-token`, `r2` and `d1`, and any module
vendored before plans (run `zbc update`). What a plan does not tell:

- `cloudflare`: the code, vars, bindings, crons and Durable Object migrations
  are not compared, nor is a secret's value. With `build` set, routes and custom domains
  are "can't tell": the build writes the config a deploy reads.
- `d1`: which migrations the ledger lacks; `statements` and `additiveColumns`
  on an existing database are "can't tell". With `requireMerged`, a plan runs
  apply's own check, reading only: a file that is not on the main branch is "an
  apply would fail" (or is named as let through, where `ZBC_ALLOW_UNMERGED`
  holds it), and a main branch the checkout does not hold is "can't
  tell: run git fetch". It runs what git is configured to run (ssh, a credential
  helper, filters).
- `cloudflare-token`: an IP restriction, an expiry, a start date or a disabled
  status is "can't tell": an apply's update does not send it.
- `cloudflare-access`: a setting made in the dashboard that the instance does
  not declare is "can't tell": an apply sends the whole application without it.

### A token for planning

A plan mints nothing. A `cloudflare-token` instance is read with the root token,
but what takes its token from one needs another credential to read with. The
Cloudflare modules use, in order, `CLOUDFLARE_PLAN_TOKEN` (environment variable
or `secrets.yaml`), the instance's own token, then `CLOUDFLARE_API_TOKEN` when
the own one exists only after an apply, and the plan says which. Make a
read-only one once:

```ts
// packages/infra/environments/production/plan-token.ts
import { cloudflareStoredTokenModule } from '../../modules/cloudflare-stored-token'

export default cloudflareStoredTokenModule.instance({
  name: 'plan-token',
  config: {
    accountId: '<account id>',
    tokenName: '<project>-plan',
    // Only the lines for the modules the environment uses.
    permissions: ['Zone Read', 'DNS Read'],
    store: { tokenValue: 'CLOUDFLARE_PLAN_TOKEN' },
  },
})
```

```bash
zbc add cloudflare-stored-token
zbc run production plan-token mint   # then commit secrets.yaml
```

Mint before the next apply: an apply of the environment stops at a stored token
that is not minted.

The names below are taken from Cloudflare's documentation and have not been
tried against an account.

Cloudflare answers the Access lists (applications, identity providers, service
tokens) with nothing in them, not a refusal, to a token that may not read them.
So where one of those is not listed, a plan first makes a read that is refused,
and says "can't tell", naming the permission, unless that read answers as it
should. An apply makes the same read before it creates, waits out a refusal for
half a minute and then fails.

| Module | Permissions to read with |
| ------ | ------------------------ |
| `cloudflare-zone` | `Zone Read`, `DNS Read`, `Zone Settings Read` |
| `cloudflare-email` | `Zone Read`, `DNS Read`, `Zone Settings Read`, `Email Routing Rules Read`, `Email Routing Addresses Read`, `Email Sending Read` |
| `cloudflare-access` | `Access: Apps and Policies Read`, `Access: Organizations, Identity Providers, and Groups Read`, `Access: Service Tokens Read` |
| `cloudflare` (Worker) | `Workers Scripts Read`, `Workers Routes Read` |
| `r2` | `Workers R2 Storage Read` |
| `d1` | `D1 Read` |

One `CLOUDFLARE_PLAN_TOKEN` reads one account. `cloudflare-token` instances
need the root token and nothing else, and a root held by the Key Broker is
enough.

```bash
zbc apply <env> [instance] [--only a,b] [--json <path>]
```

Discovers every `*.ts` in `packages/infra/environments/<env>/`, decrypts
`secrets.yaml`, sorts the instances by imports, and applies each one. An
`ephemeral` instance is destroyed first. Naming an instance, or listing several
with `--only`, applies those plus everything they import.

`--json <path>` writes `{ env, instances: [{ name, module, outputs }] }` after a
successful apply. Declared secret outputs appear as `[redacted]`, but treat the
file as sensitive and delete it once read. It is written to a path rather than
stdout because modules run builds with inherited stdio.

```bash
zbc destroy <env> [instance]
```

With no instance, tears down every instance whose module defines `destroy`, in
reverse dependency order. Instances without `destroy`, and instances set
`retain: true`, are skipped and say so; naming a retained instance is refused. If
a destroy needs an import's outputs, the engine applies that import on demand
and tears it down later in the same run, unless the destroy that needed it
failed: then it stays, and the run names it as live. With an instance, tears down only that
instance, never its imports. An instance whose destroy reads an output of an
import cannot be destroyed by name: outputs are not kept between runs, so
applying the import first changes nothing. Delete it in the provider by hand,
and remove its instance file. (Only a destroy of the whole environment applies such an import on demand, and
it destroys everything else there that can be destroyed.)

A destroy that fails does not end the run. The instance and everything it
imports, directly or through others, are left standing, the rest are destroyed,
and the command ends by naming what still stands and exits non-zero. A resource
that is already gone is a success. Fix what failed and run it again.

Every command refuses an argument it has no place for, a flag it does not have,
an empty name or value and a second `--flag` where only one value is read, before
doing anything: `zbc apply <env> a b` is an error (`--only a,b` is how to name
two), and so are `zbc apply <env> --only a --only b`, `zbc destroy <env> --only a`
and `zbc destroy <env> ""`. `secret exec --only` and `update --overwrite-module`
may be repeated. `apply` has no `--dry-run`: that is `zbc plan`.

```bash
zbc deploy <env> <app> [--built]
zbc live <env> <app> [--json]
zbc back <env> <app> [--from <commit>]
```

`<app>` is the instance that deploys a Worker (the `cloudflare` module).
`apply` is for infrastructure and for an app's first deploy; `deploy` is for new
code and can change nothing else. It puts the checkout's commit live: it builds
without the keys (so a database migration inside `build.command` fails), uploads
a version that serves nobody, compares its bindings, vars, secret names,
compatibility date and flags, crons and `assets` options with the live one's,
and switches only if they match. What differs is named, and
`zbc apply <env> <app>` is what changes it. The `assets` options (`not_found_handling`,
`html_handling`, `run_worker_first`, not the folder or its files) are compared
with what the last `apply` or `deploy` wrote down with the live version; where
nothing is written down, it says it cannot tell and goes on. `deploy` needs `CLOUDFLARE_API_TOKEN` in the environment, opens no secrets file
and applies no import. It refuses a Worker with containers, uncommitted changes
to tracked files, and a var, binding or `deployCheck` header that comes from
`secrets.yaml` or an import. Routes, queue consumers and logging settings are
not part of a version and are not compared.

`--built` is for a build an earlier step made: it runs none, and stops with
nothing uploaded where the assets folder the wrangler config names is missing or
empty, or where that config has a `build.command` of its own. All else is the
same.

`live` says which commit is live, since when and by which command, and the same
of the version that was live before that one first went live. It only reads.

`back` switches to that version with the same one call, and no build. It changes
nothing, and says why, where the version is tied to something else than the live
one (the comparison of `deploy`, without the crons, which are not a version's),
where no earlier one is listed (so run again it never returns to the one that
was left), and where Cloudflare refuses because a secret changed in between
(code 10220; it is not forced). `--from <commit>` (at least 7 characters) goes
back only while that commit is what is live; otherwise it says what is, changes
nothing and exits 0. `deployCheck` is not run.

The last line each prints on stdout is one sentence saying what came of it
(`--json`: the data, with that sentence as `summary`); exit 0 or 1.

```bash
zbc run <env> <instance> [action] [--yes]
```

With no action, lists the actions the instance's module declares. With one,
runs that action alone: it is never part of `apply` or `destroy`, it does not
apply the instance itself, and it emits nothing. An `irreversible` action is
refused without `--yes` before anything is applied. An action is also refused
when the CLI is older than the version `.zbc-vendor.json` records, since the CLI
is what stores a minted secret: run it as `bunx @zabaca/zbc@<that version> run …`.

## Inspect

```bash
zbc list <env> [--json] [--check]
```

Shows what the environment declares, in apply order: module, `ephemeral`,
`retain`, whether `destroy` reaches it, imports, and actions. It runs no module and calls no
provider. `--json` prints `{ env, instances }` on stdout, nothing else. `--check`
also reads every instance's config with its module's schema and exits non-zero
when one is refused, naming each on stderr: what an apply would stop on, found
before anything is applied. That includes a setting the module does not declare
(a typo, or a key a module no longer reads): its schema would drop it, so the
apply refuses it by name. It opens no secret and reads no import. It also warns,
and still exits zero, of `ephemeral: true` written inside `config` (move it onto
the instance, beside `name`), and of a `secrets.yaml` encrypted to other keys
than its rule in `.sops.yaml` names, with the `sops updatekeys` command that
re-wraps it: only the public keys in the two files are read.

## Secrets

```bash
zbc secret request <KEY> [KEY…] [--env production] [--reason <text>] [--relay <url>] [--timeout 300]
```

Asks a human for values through the project's Secret Relay. It prints a URL and
a pairing code, opens a browser when there is a TTY, waits for the submission,
and writes the values through `sops`. Keys that are already set are skipped.
An encrypted `secrets.yaml` stays encrypted, to its own recipients, wherever
`.sops.yaml` is; where zbc cannot write every value encrypted it writes nothing
and says why. A value the file's own settings leave unencrypted is named as it is
stored.
The relay URL comes from a `secret-relay` instance (production first) unless
`--relay` is given.

```bash
zbc secret list [--env production]
```

Lists registry-declared and present keys as `set` or `missing`. Never prints
values.

```bash
zbc secret get <env> <key> [--allow-blank]
```

Prints one decrypted value on stdout, for shell substitution. A missing key
exits non-zero with nothing on stdout. A key that is present but empty needs
`--allow-blank`.

```bash
zbc secret exec <env> [--only NAME,NAME] -- <command> [args...]
```

Runs a command with the environment's decrypted secrets in its environment,
nothing written to disk and no value in zbc's output or arguments. Without
`--only` every key that can be a variable name and has a single text value is
passed; with it, only those named (a missing, blank or structured one fails by
name), and `--only` with no names, or an unknown option, is refused. A secret
named `PATH`, `LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`, `NODE_OPTIONS` or
`BUN_OPTIONS` is passed with a warning. With no local age key named and no
cached sign-in, a project with a Key Broker waits for a browser sign-in, so an
unattended run names its key (`SOPS_AGE_KEY_FILE`). The command is not run
through a shell; use `-- sh -c '...'` for that. Its exit code is returned.

```bash
zbc secret open <file> [--extract '<path>'] [--broker <url>]
```

Prints any age-encrypted sops YAML or JSON file, decrypted, to stdout, in or out
of a zbc project (no `zbc.config.ts` needed). `--extract` prints one value:
`'["db"]["password"]'` (sops syntax) or `db.password`. An age key on the machine
that opens the file is used first; when none does, the Key Broker opens it as the
person signed in through Cloudflare Access: `--broker`, else the nearest
`zbc.config.ts`'s `keyBroker`, else `https://keys.zabaca.com`. A key named in
`SOPS_AGE_KEY`, `SOPS_AGE_KEY_FILE` or `SOPS_AGE_KEY_CMD` that does not open the
file fails the command rather than falling back. Dotenv and ini sops files are
not supported. It only reads; changing such a file is `sops` with a key.

```bash
zbc secret edit [env] [--relay <url>] [--timeout 600]
```

Lets a human edit the whole `secrets.yaml` in their browser through the relay.
`sops` decrypts and re-encrypts it.

```bash
zbc secret broker keys
zbc secret broker create-key <name>
zbc secret broker log [--limit 50]
zbc secret broker bookmark
zbc secret broker restore --bookmark <bookmark> --yes
zbc secret broker restore --to <time> --yes
```

For a project with a Key Broker (`keyBroker: { url }` in `zbc.config.ts`, from
`zbc add key-broker`). Such a project keeps no age key on the machine: every
command that reads `secrets.yaml` asks the broker for the file's data key, as
the person signed in through Cloudflare Access (`cloudflared` opens a browser
the first time) or, in GitHub Actions, as the run (the job needs
`permissions: id-token: write`). `keys` lists the broker's keys with the
recipients that go in `.sops.yaml`, `create-key` makes one (name it for the project, `myproject-production`: a
broker can serve several repositories and a name that exists is refused), and
`log` shows who opened what. An age key named in `SOPS_AGE_KEY`, `SOPS_AGE_KEY_FILE` or
`SOPS_AGE_KEY_CMD` is used in place of the broker. With
`keyBroker: { url, rootToken: 'CLOUDFLARE_ROOT_TOKEN' }` the broker also holds
the Cloudflare root token, and `secrets.yaml` carries none: during `apply`,
`destroy` and `run`, a module that mints a token with that secret has the
broker make the call (a variable of that name in the environment is the root
itself, used directly). Plain `sops <file>` does not
open a file there; use `zbc secret edit`. Writes re-encrypt the whole file.

The broker's keys have no copy anywhere, but its storage keeps thirty days of
its own history. `bookmark` prints the point the storage is at now; take one
before anything risky. `restore` takes the whole storage back to a bookmark
(exact) or to a time (`--to`, the nearest point the history marks, which can be
earlier than asked): every key created and every log line written since is
removed, for every project on that broker, so it needs `--yes`. It prints the
keys held afterwards and a bookmark that undoes it. Each `create-key` line in
the log carries the bookmark of the storage with that key in it. This does not
replace the offline recipient: history does not outlive the Worker.
