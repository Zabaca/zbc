# @zabaca/zbc

Notes for releases that change behaviour a consumer depends on. Releases that
only add or fix things are described by their `release(cli): @zabaca/zbc <x.y.z>`
commit message and the PRs it names; this file exists for the ones a consumer
has to read before upgrading.

## Unreleased

**`zbc deploy <env> <app>` and `zbc live <env> <app>`.** `deploy` puts the
checkout's commit live in a Worker that is there already and changes nothing
else; `live` says which commit is live and which one was before it. `zbc apply`
now writes the commit down on the version it deploys (`--tag`, `--message`),
where the project is a git checkout and its wrangler has those flags. A project
needs `zbc update` for the module to take the new commands.

**`zbc back <env> <app>` and `zbc deploy --built`.** `back` switches the app to
the version that was live before, with no build, and changes nothing where that
version is tied to something else, where none is listed, or where a secret
changed in between; `--from <commit>` goes back only while that commit is live.
`deploy --built` puts live what an earlier step built and runs no build.

**`zbc deploy` stops where the way static files are served would change**
(`not_found_handling`, `html_handling`, `run_worker_first`). `apply` and
`deploy` now write these down with each version. After `zbc update`, the first
deploy says it cannot tell, unless an apply came before it.

## 0.38.0

**walgit is now pulled from [its own repository](https://github.com/Zabaca/walgit).**
`zbc add walgit` pulls it into `packages/walgit` as a git subtree, and
`zbc update walgit` pulls newer versions over it. `add` now needs a clean git
tree and no longer asks for secrets: `packages/walgit/docs/install.md` lists
them.

If you already have walgit, nothing breaks if you do nothing: your copy, its
instance files and what you deployed stay as they are. To get newer versions,
run `zbc update walgit`. It changes nothing in a copied folder; it prints the
steps that replace it with a pulled one and carry your edits over.

**Do not deploy the new walgit over a server still on `WalgitContainer`.** A
walgit server set up from an old copy (zbc 0.22 or older) that still runs the
older `WalgitContainer` (`wrangler containers list` shows
`walgit-walgitcontainer` and no application for `WalgitDurableContainer`) must
not deploy the new version over it, because the in-between release that moves a
deployment across is not in it and every git request would fail, so stay on the
copy you have
([walgit's install guide, "If you already run walgit"](https://github.com/Zabaca/walgit/blob/main/docs/install.md#if-you-already-run-walgit)).

**The agentgit plugin now comes from walgit's own repository.** An installed one
stays enabled.

**`zbc init` now keeps `.dev.vars*` files out of git**; `.dev.vars.example`
still goes in.

**The warehouse app template is gone.** [croft](https://github.com/Zabaca/croft)
does that job. `zbc add warehouse` says so and changes nothing. A project that
added it keeps its copy as its own: `zbc update` leaves it alone and says the
same line, and its instance files and deployed resources are as they were.

## 0.37.2

**`zbc plan` lets a file ask git, and names a file it cannot load.** An instance
file that ran a command as it loaded (a `git rev-parse` for a version, say) was
refused under plan's hold, and plan then listed no instance at all and did not
say which file it was.

- Three of git's reads now run as a file loads: `rev-parse`, `describe` (without
  `--dirty`) and `status --porcelain`, by argument list or as one plain command.
  One is refused where plan's answer might not be an apply's: a `GIT_` variable
  that can change it, another `git` first on `PATH`, a failure in a partial
  clone, or a `status` that would run a filter or enter a submodule.
- Anything else that starts a process is still refused, and the message says
  where to put it.
- A file that does not load is named with its line and why, the others are
  planned, and the run exits 3 (`notLoaded` in `--json`). Where nothing could be
  loaded it says nothing was planned. A file that fails of its own, which exited
  1 with a stack trace, is reported the same way, with the word that an apply
  would stop there.
- The others are planned as they loaded, and may differ where they share code
  with a file that did not; the last line says the plan is not the whole
  environment. `--json` lists the files in `notLoaded` and `summary.notLoaded`.

**Values could be written unencrypted into an encrypted `secrets.yaml`.** Two
ways. With no `.sops.yaml` at the project's root (one kept a folder up, say, or
removed), `zbc secret request`, `zbc add` and an action that stores a secret
(`zbc run`) wrote the new value plain beside the encrypted ones. And where a rule
in reach leaves values plain (`encrypted_regex: ^(data|stringData)$`, usual in a
Kubernetes repository), one write through the Key Broker put every value, old and
new, on disk plain. **Look in your own files and their history:** in a file that has
a `sops:` block, any value outside that block that does not begin `ENC[`, except an
empty one and those you left plain on purpose. Replace any you find at its provider.
Now:

- An encrypted file is only ever written back encrypted, to the recipients and
  with the settings it has, with a key on the machine or through the Key Broker.
  No rule of `.sops.yaml` changes an existing file's keys.
  **So a change of recipients in `.sops.yaml` is now yours to carry into each file,**
  where a write through the Key Broker used to do it. After adding one, run
  `sops updatekeys <file>` with a key on the machine. After removing one, run that and
  then `sops rotate -i <file>`: without the first the removed key still opens new
  values, and without the second its holder may still have the key inside the file.
  What they could read before is known to them, so replace those values too.
  `zbc list <env> --check` names a file whose keys and rule differ.
- A file that also has a cloud provider's KMS keys, Vault keys or key groups is not
  written through the Key Broker, which cannot write it back to them: it is refused.
  Change it with `sops` and one of its keys.
- What sops wrote is read before it replaces a file: a value left unencrypted
  that the file's own settings do not leave so is refused, and nothing written.
  A new file under a rule with `encrypted_regex` is refused for that reason.
- A new or plain file takes a rule from a `.sops.yaml` in the project or above it
  up to the repository's root, no further, and `zbc` says so when a rule above
  the project encrypts a file that was plain. A new `secrets.yaml` is not started
  plain where another environment's is encrypted.
- Values reach sops on stdin, never in its arguments, where every process on the
  machine could read them. With a key on the machine that takes sops 3.11; an
  older one (3.9, 3.10) reads and writes the file whole, which it can for a file
  encrypted to age keys and no other.
- `SOPS_AGE_RECIPIENTS`, `SOPS_KMS_ARN`, `SOPS_PGP_FP` and sops's other
  variables that name keys are kept from the sops that writes, which would have
  encrypted to them in place of the file's own keys (through the Key Broker,
  locking the broker out). What was written is refused if its keys differ.
- A value the file's own settings leave unencrypted is named when it is stored,
  with the setting that does it.
- A new file's rule is judged before anyone is asked for its values.
- sops's messages are not passed on where they can quote a value. A file that
  already holds a plain value is named, key by key, and left alone.
- A write that fails leaves the file as it was, also with several values, and a
  stopped one leaves no copy in the project.
- `zbc secret edit` opens a file no rule of `.sops.yaml` covers, which `sops`
  alone refuses, and works with sops 3.9.0.

**A value could change when `secrets.yaml` was written whole.** Through the Key
Broker, and into a new file, text that sops reads as something else was stored as
that: `2024-06-20` as a date, after which zbc could not read the file, `1_000` as
the number 1000. Through the broker a write of another key could do it to a value
already there. Look in your files for `type:time]`, and for `type:int]` or
`type:float]` where you meant text. Set such a number again from where it came, with
`zbc secret edit`; for a date, any write names the key and the way out. Now every string reaches sops quoted, and the
result is read back, value and type, before it replaces the file. A file written
whole also:

- is refused when its MAC does not match its values, as `sops set` refuses it
  (a merge of two branches can leave one so);
- keeps integers past what a JavaScript number holds, which were rounded (one
  left unencrypted has to be in quotes, and `zbc` says so);
- is refused while the file holds a value stored as a date, which would be
  saved as other text than was entered; the key is named, with the way out;
- says so when it drops comments the file had.

**`zbc list <env> --check` warns when `secrets.yaml` is encrypted to other keys
than its rule in `.sops.yaml` names.** It reads the public keys in the two files,
so it needs no age key and opens nothing, and it names the `sops updatekeys`
command. A warning only: the exit code is what it was. A file gets another
project's keys when it is encrypted from that project's folder
(`sops -e --filename-override` with no `--config`), or when `.sops.yaml` changed
after the file was made, and nothing else said so.

**`zbc update` in subtree mode reports a file the pull replaced apart** from the
files of yours it replaced: the pull has committed it, so a bare `git diff` shows
nothing, and the report gives the command that does.

## 0.37.1

**`zbc plan` no longer says "to create" about a Cloudflare Access object the
token may not read** (needs `zbc update`). Cloudflare answers those lists with
nothing in them instead of refusing, so a plan read with a deploy token said it
would create an application that exists. It now says "can't tell" and names the
permission to read with.

**An apply asks the same before it creates** an Access application, policy or
sign-in method, and so does `mint` before a service token. A permission just
granted takes a moment to work, and until then the list is empty too: a refusal
(or a rate limit or a server error) is waited out for half a minute, then the
apply fails and, for a refusal, names the permission.

**Other "create" lines read off a list:** a bucket not listed is asked for by
name, and where there is no such read (custom domains, routes, sending domains,
destination addresses) the line says that one the token may not see reads the
same.

A plan that hid text as `[redacted]` now says underneath what that means
(`redacted` in `--json`).

**`zbc update` no longer brings back a key you deleted from the engine's
`config.ts`.** Where the file also held a key typed by hand, it was replaced
whole. The update now stops, and whenever it stops on that file it says why,
with the line: a missing `.zbc-vendor.json` is named where it is the cause.

**Email Routing** (needs `zbc update`):

- A sub-domain whose routing records are answered as a plain list, with an MX
  that is not Email Routing's, is no longer read as set up: a plan says it
  can't tell, and an apply asks for the records.
- At the apex, whose records carry no status, an apply now warns when the zone's
  Email Routing reports itself unconfigured or misconfigured, and a plan says
  so.
- A destination address that is not listed is asked for among the unverified
  too before it is called new, or created.
- An apply finds rules and destination addresses past the first 50, where it
  would have made them again.
- An `errors` or `records` entry that is not an object no longer fails the
  apply or the plan.

**A root token the Key Broker holds no longer reads as missing from
`secrets.yaml`.** With an age key named (`SOPS_AGE_KEY`, `SOPS_AGE_KEY_FILE` or
`SOPS_AGE_KEY_CMD`) the broker is not asked, and `plan`, `apply`, `destroy` and
`run` now say that, which setting to unset, and that the root can be set in the
environment instead. `secret get` and `secret exec` say the broker never hands it
out. Only the words changed: a key that is only missing reads as before, and a
module that can go without the root still reads it as absent.

## 0.37.0

**A command that did something other than what you typed, or failed without
saying so, now exits non-zero.** Before upgrading, look at the scripts and CI
jobs that call `zbc`. After upgrading the CLI, run `zbc update` too.

If your CI runs `bunx @zabaca/zbc` with no version, it takes this release by
itself: check its calls now, or pin `@zabaca/zbc@0.36.0` until you have.

### What needs what

The new CLI alone brings every refusal below, and a `zbc destroy` that carries on
past a failed instance. The modules live in your project, so the deletes that
used to be swallowed, and the `cloudflare-email` changes, arrive only with
`zbc update`. Until you run it, `zbc destroy` can still print `destroyed` over a
resource that is there. In copy mode `zbc update` keeps a module you have edited,
which keeps its old behaviour. A CLI older than 0.37.0 running updated modules
stops the run at a failed delete
([ADR-0028](https://github.com/Zabaca/zbc/blob/main/docs/adr/0028-a-destroy-says-what-it-left-standing.md)).

### Commands that are now refused

Each is refused before anything is read or touched, with the form that works
where there is one.

- **An argument with no place.** `zbc apply <env> a b` applied `a`, dropped `b`
  and exited 0. To apply both, write `zbc apply <env> --only a,b`. The same holds
  for `destroy`, `run`, `list`, `add`, `init`, `update` and the `secret`
  commands (`secret request` still takes several keys).
- **An unknown flag.** It was ignored, along with the word after it, so
  `zbc destroy <env> --only a` tore down the whole environment. There is no
  `--dry-run`; to look first, run `zbc plan <env>`. A camelCase spelling of a flag that has a default
  (`--overwriteEdits`), a lone `-` and a `--version` after a command were ignored
  too. What follows `--` in `secret exec` is the child command's, as before.
- **An empty or blank name.** `zbc destroy <env> "$NAME"` with `NAME` unset
  destroyed the whole environment. Check that the variables in your scripts are
  set. A list with one blank entry (`a,b,`) still works.
- **An empty value**, such as `--dir ""`, `--ref=` or a bare `--json`.
  `--flag=` with nothing after it took the next word: `zbc apply <env> --json= a`
  applied every instance and wrote the result to a file named `a`.
- **A value that starts with `-` and no `=`.** `--reason "--urgent"` was read as
  another flag and the reason was dropped. Write `--reason=<value>`.
- **A flag that takes one value, given twice.** The command crashed or
  misread the pair. Write `--only a --only b` as `--only a,b`.
  `secret exec --only` and `update --overwrite-module` still add up.

`zbc init --no-sops` is now honoured; it was ignored.

### `zbc destroy`

- **It no longer reports `destroyed` over what is still there** (needs
  `zbc update`). `cloudflare`, `turso`, `d1`, `r2`, `cloudflare-email`, `fly`
  and `incus-storage-pool` logged a failed delete and returned; now they fail. A
  resource that is already gone is still a success. A teardown in CI that passed
  while leaving, say, a non-empty bucket behind now fails there: empty or remove
  what it names, and run it again.
- **It goes on past a failed instance** instead of stopping there, your own
  modules' failures included. What the failed instance imports is left standing;
  everything else is destroyed. The run ends by naming what stands and exits
  non-zero. An import it applied on demand for a destroy that then failed is left
  live, and named.
- **Some instances can only be deleted by hand**: one that reads an import's
  output, destroyed by name, or one behind a credential that rotates `'never'`.
  Outputs are not kept between runs, so no earlier `apply` helps. Delete the
  resource in the provider, then remove its instance file: behind such a
  credential, every later destroy of the environment is refused while the file
  is there.
- **An `ephemeral` instance's re-apply is not stopped** by a delete that used to
  be swallowed; it prints what was not cleared.

### `cloudflare-email` destroy removes less (needs `zbc update`)

- Only an instance with `enableRouting` touches routing, and it resets the
  catch-all only when it declares `catchAll`.
- It deletes the rules of the addresses it declares, not every `zbc:` rule in the
  zone. Another one on its domain is left and named.
- It turns routing off for the zone only when no enabled rule and no enabled
  catch-all is left, whether zbc made them or not; otherwise it says what still
  uses routing and leaves it on. A Worker that sends from the zone without Email
  Sending, and routing records pointed at another provider, use routing without a
  rule, so turning it off says what may stop.
- If what uses routing cannot be listed, routing stays on and the destroy fails.

### New in this release

**`cloudflare-email` reads Cloudflare's answer about a subdomain's routing
records (needs `zbc update`).** It took the answer for a list, which the API no
longer sends for a subdomain, so it said the records were lacking whatever was
there: `zbc plan` showed a change on every run and each apply asked for them
again. A record is now lacking when Cloudflare names it as missing. An answer it
cannot read shows as can't tell in a plan, and an apply asks for the records as
before. On a zone's root domain, an apply no longer warns that its routing
records are not verified, and `dnsStatus` says `unreported` for them where it
said `unknown`: Cloudflare sends no status.

**A fresh `zbc init` loads again.** Since Bun 1.3, a new project's install is
"isolated": a package reaches only what it declares. So `zbc.config.ts` could
not find `@<project>/infra` (copy mode, every published version), and a module
under `vendor/zbc` could not find `zod` (subtree mode, since 0.10.2). `zbc init`
now imports the engine by path, and a new subtree project gets a `bunfig.toml`
asking for a hoisted install. npm and Bun 1.2 were not affected. It also
typechecks: `packages/infra/tsconfig.json` sets `noEmit` in place of `rootDir`
and `outDir`, since `rootDir` failed on every instance importing from
`vendor/zbc`, and a workspace with no
root `tsconfig.json` gets one. `zbc add warehouse` now writes the app's
`bunfig.toml`, which no published package held.

`zbc update` changes neither: a project that loads keeps working. One that does
not, in copy mode, changes the import in `zbc.config.ts` to
`./packages/infra/src/index`; in subtree mode, add `linker = "hoisted"` under
`[install]` in `bunfig.toml` and run `bun install`. `tsc` reporting TS6059 in a
subtree project: in `packages/infra/tsconfig.json`, replace `rootDir` and
`outDir` with `"noEmit": true`.

**`zbc plan <env>` shows what an apply would do, and applies nothing**
([ADR-0029](https://github.com/Zabaca/zbc/blob/main/docs/adr/0029-a-plan-is-a-verb-that-cannot-write.md)).
Exit `0` nothing, `2` an apply would do something (differences are named apart
from what every apply does anyway), `3` could not tell. The plans are in the
modules your project holds, so after upgrading the CLI run `zbc update`: until
then every instance reads "can't tell". `cloudflare`, `cloudflare-zone`,
`cloudflare-email`, `cloudflare-access`, `cloudflare-token`,
`cloudflare-stored-token`, `r2` and `d1` have a plan. What an apply does is
unchanged. To read behind a minted token, a plan takes `CLOUDFLARE_PLAN_TOKEN`;
the permission names listed for it come from Cloudflare's documentation and have
not been tried against an account. A module `zbc update` keeps because you
edited it has its old code, so it reads "can't tell" until you take the new one.

Opening the secrets may start `cloudflared` (a Key Broker sign-in) or the
command in `SOPS_AGE_KEY_CMD`; after that a plan starts no process except the
git reads `requireMerged` makes. With it, a `d1` plan says whether the files are
merged, which of them `ZBC_ALLOW_UNMERGED` lets through, or "run git fetch"
where the checkout does not hold the main branch's newest commit.

A CLI without the command refuses it (`Unknown command plan`) and does nothing.

**Use Bun 1.4.3 or later.** Below it, a command that starts another program
(sops, git, wrangler) can hang ([oven-sh/bun#34069](https://github.com/oven-sh/bun/issues/34069)).
`apply`, `destroy`, `plan` and `secret` say so on stderr, and run all the same;
beside `--json` they say nothing.

**A database change can be refused until it is merged, and every apply proves
none was left out.** For the `d1` and `turso` modules with `migrationsDir`; run
`zbc update` to get it.

#### Opt in: `requireMerged`

```ts
config: { ..., migrationsDir: 'db/migrations', requireMerged: true }
```

Nothing is touched unless every migration file in the folder (for `turso`, every
one the journal names, and its journal entry) is on the main branch of the
`origin` remote with the same content. The remote is asked, so it works in a
shallow, detached CI checkout and on a laptop that is behind. `true` takes the
branch the remote's HEAD names; `{ branch: 'release' }` another. It is off until
set, because an instance cannot tell production from a preview, where unmerged
migrations are the point: set `false` there. To run unmerged files once, set
`ZBC_ALLOW_UNMERGED` for that run to the value the refusal prints; that is a
person's decision, so an agent asks its user first. A migration on the main
branch that is neither in the checkout nor in the database is named in a warning.

In CI the job has to be able to fetch from the remote (on GitHub Actions,
`contents: read` and `persist-credentials` left on).

#### On every apply with `migrationsDir`, without opting in

- **One line says `requireMerged` is unset**, where it is. `false` silences it.
- **The ledger is read back** after migrating, and the apply fails naming any
  migration with no row. A ledger row with no file is warned about.
  - `d1`: a symlinked `.sql` file, which wrangler skips while reporting success,
    now fails the apply.
  - `turso`: drizzle skips an entry dated (`when`) no later than the last one it
    ran, and still succeeds. That now fails the apply. If such SQL was run by
    hand and never recorded, the error prints the `INSERT` that records it. A
    migration re-dated after it ran is matched by its file's hash, and counts as
    run; a `.sql` file the journal does not name is warned about. One matched by
    date alone (edited since it ran, or dated like a row of other SQL) counts as
    run and is warned about: "its SQL does not match what the ledger recorded". Line
    endings are not a difference.
- **`d1`: `CLOUDFLARE_ENV` no longer reaches the migrator.** wrangler is run
  with `--env=`, so migrations go to the database the instance names.
- **A test that stubs the D1 API** for such an instance must now answer
  `SELECT name FROM d1_migrations` with a row per migration.

**`zbc update` now moves the CLI version your project names, and a CLI older
than your engine is refused.** Exact `@zabaca/zbc` pins in `package.json`, and
the `bunx`, `bun x`, `npx` and `dlx` calls in `.github/workflows/` and
`.github/actions/` that name no version, an exact one or `latest`, are rewritten
to the version you update to (never back to an older one), so your next
unattended deploy runs that version and no newer one. The CLI named any other
way is listed for you to change. Run
`bunx @zabaca/zbc@latest update` to move up: in a pinned project a bare
`bunx @zabaca/zbc update` runs the pinned CLI and changes nothing.

Also in this release:

- A new project from `zbc init` names the version it was made with, in
  `package.json` and in the scaffolded workflows.
- `zbc update` ends with one report: what it changed, what it kept because you
  edited it, what is left to do by hand (`zbc plan <env>` among it, to look
  before the next apply), and these notes from your old version on. It then
  loads every environment (`zbc list <env> --check`) and reports what fails. A failure part way leaves the tree as it was, so it does not start
  during a git operation or over changed files git was told to ignore.
- Subtree mode: a subtree whose squash commit a squash-merged pull request
  dropped is linked again; a conflicted file that reads exactly like an older
  published one is taken; a conflict with your own edit is undone, with the
  command to merge it yourself; a second, copied engine beside the subtree is
  refreshed too.
- Copy mode: a library a refreshed module imports is added rather than named,
  and an engine `config.ts` edited only to type a key the new one declares no
  longer stops the update, when `.zbc-vendor.json` says the release you vendored
  lacked that key.
- **Copy mode: a comment you added or rewrote is now your edit.** A file is
  replaced only when it is one zbc published, or a formatter's rewriting of one;
  comments and string contents count. Before, a comment was ignored, and some
  real code was hidden from the comparison with it, so an edit could be replaced
  unsaid. So an update may now keep a module, or stop for the engine, that an
  earlier one replaced.
- Where a repository holds more than one zbc project, a pin moves only where the
  folder the call runs in is certain; the rest are listed.
- `zbc add` in copy mode refuses, before writing, a module your copied engine is
  too old to load.
- `zbc list <env> --check` warns of `ephemeral: true` written inside `config`.

## 0.36.0

Two new refusals; run `zbc list <env> --check` and read the second before
upgrading.

**An instance config with a key its module does not declare now fails the
apply.** Until now a module's schema dropped such a key and the apply went
ahead without it: a typo (`workerSecret:`), a key a project's edited copy of a
module read before `zbc update` replaced it, or `ephemeral: true` inside
`config` on a module other than `turso`, `r2`, `fly` and `cloudflare-token`.
`zbc apply`, `zbc destroy` and `zbc run` now refuse it before the module runs,
naming the instance, the module and each key by its dotted path. Run
`zbc list <env> --check` before upgrading: it reports every such key in the
environment without applying anything. Fix the spelling, remove the key, or,
for a module of your own that reads free-form keys, declare them in its schema
(`z.record`, or `.passthrough()`).

**`cloudflare`: a package a build tool configured must be built for the
instance's `wranglerEnv`.** When the package's `.wrangler/deploy/config.json`
exists (the Vite plugin writes it, and so does any build that uses it), the
module now reads the config that file points at and checks it before
deploying, whatever the instance's `routes` and `bindings`. Three things are
refused before wrangler runs:

- An instance with a `wranglerEnv` whose package was built without
  `CLOUDFLARE_ENV`, or with a different one. A build made without
  `CLOUDFLARE_ENV` holds the top-level config, not the `env.<name>` block, so
  it now serves only an instance that names no `wranglerEnv`; `production` is
  not assumed. Build with `CLOUDFLARE_ENV=<wranglerEnv>` (in the instance's
  `build.command` or its environment), as the error says.
- An instance with no `wranglerEnv` whose package was built with
  `CLOUDFLARE_ENV` set.
- A pointer with no `configPath`, or one naming a config that is not there
  (a stale `.wrangler/` left by an old build): delete the folder or rebuild.

A package with no pointer is unchanged. Until now the deploy followed the
pointer whatever `wranglerEnv` said, so a preview apply of a production build
could deploy over the production Worker.

Also in this release, nothing to change for them:

- `cloudflare`: a `routes` entry may name its zone, `{ pattern, zoneName }` or
  `{ pattern, zoneId }`, for a zone that also carries Cloudflare for SaaS
  custom hostnames. Any such entry writes the whole list into the generated
  config (replacing that block's own `routes`), and works with a built config.
  A `zoneName` that looks like a subdomain prints a warning.
- `cloudflare`: Worker secrets go up with the deploy (`wrangler deploy
  --secrets-file`) when the installed wrangler supports it, so a container the
  deploy rolls already has them; an older wrangler still gets `secret put`.
- `zbc secret exec <env> [--only A,B] -- <command>` runs a command with an
  environment's secrets in its environment, written nowhere else.
- `zbc add --list` names every module, app and library `zbc add` accepts.
- `zbc init` writes `docs/agents/domain.md` and a "Domain docs" section in
  the CLAUDE.md it scaffolds (new projects only), and no copied template has
  an em dash left.
- The `walgit` app template, for a copy taken from this version: admin routes
  are off unless `WALGIT_ADMIN` is set, a scoped token lives at most 30 days,
  revocation survives deleting a repository, compares are capped per tenant,
  and the browse endpoint gains `op=archive` (a commit as a tar.gz) and
  `op=mergeable`. An existing copy changes only when its project takes it.

## 0.33.0

**`keyBroker.rootToken` in `zbc.config.ts`** (nothing to change unless you want
it): the name of a secret whose holder is the Key Broker, so no `secrets.yaml`
carries the account's root token. A project whose vendored engine predates this
version refuses the key in a typecheck until `zbc update`.

## 0.31.0

**`keyBroker` in `zbc.config.ts`** (nothing to change unless you want it): a
project that deploys the `key-broker` app has its `secrets.yaml` files opened
by the broker, and keeps no age key on the machine. A project whose vendored
engine predates this version refuses the key in a typecheck until `zbc update`.

## 0.30.2

Finishes 0.30.1; take this one in its place. A CLI from before actions could
store anything (older than 0.27.0) hands a module a context with no
`storeSecret`, and 0.30.1 marked the stand-in for it as able to store. `rotate`
then passed the check, killed the old secret, and lost the new one when the
store threw. The stand-in is no longer marked; `cloudflare-access` and
`cloudflare-stored-token` both call `assertCanStore(ctx)` before the provider
is asked for anything, and it is exported for a module of your own.

## 0.30.1

**Read this if any instance has `serviceTokenSecret: { environment, key }`**, or
if anyone runs actions with a bare `bunx @zabaca/zbc`.

An action stores what it mints through the CLI that is running, not through
the project's vendored engine. A CLI older than 0.28.0 drops the environment a
store names: `rotate` on such an instance killed the old secret, filed the new
one in the environment being run, and the module's line named the other. bunx
serves whatever version it has cached, so a bare `bunx @zabaca/zbc` can be that
CLI in a project vendored at 0.29.0.

Three refusals now stand in the way:

- **`zbc run <env> <instance> <action>` refuses** when the CLI is older than
  the version `.zbc-vendor.json` records, and names the command to run. Listing
  actions still works. `zbc apply` still only warns.
- **`cloudflare-access` `mint` and `rotate` refuse before calling Cloudflare**
  when the store cannot reach the environment named. This is in the vendored
  module, so it holds under an old CLI once the project is on this version.
- A module of your own that calls `ctx.storeSecret(key, value, { environment })`
  under such a CLI gets an error saying the value went to the environment being
  run. `canStoreInEnvironment(ctx)`, exported beside `defineModule`, is the
  question to ask before an irreversible call.

What to do: `zbc update` to this version, and pin the version in any runbook
that runs an action (`bunx @zabaca/zbc@<version> run …`).

## 0.30.0

Nothing to change before upgrading. Three additions:

- **`zbc list <env> --check`** reads every instance's config with its module's
  schema, names each refusal on stderr and exits non-zero. An apply parses a
  config only as it reaches the instance; this finds it before anything is
  applied, with no provider call, secret or import.
- **`cloudflare-access`: `serviceTokenClientId: 'KEY'`.** `mint` and `rotate`
  store the token's client id under that key beside the secret, in another
  environment's file when the secret goes there. For an existing token, put the
  id under the key by hand, or it lands at the next rotate.
- **`d1`: `wranglerWorkdir`**, the package whose wrangler runs `migrationsDir`
  (the Worker's own, in a workspace that installs wrangler there). A named
  wrangler that is not installed fails the apply; there is no fallback.

## 0.29.0

Nothing to change before upgrading. Three things one consumer kept a fork of
four modules for:

- **`r2`: `lifecycle`**, object-expiry rules as config. The whole set is PUT on
  every apply, so a rule that exists only in the dashboard is removed; leave the
  key out to manage lifecycle elsewhere.
- **`cloudflare`: `pruneCustomDomains`**. After the deploy, a custom domain on
  this Worker that its wrangler config no longer declares is removed. Off by
  default.
- **`cloudflare-email`: `zone`**, the zone by name in place of `zoneId`. The
  token then needs Zone Read.

## 0.28.0

Nothing to change before upgrading; five things consumers asked for.

- **`cloudflare-access`: `serviceTokenSecret: { environment, key }`.** A token
  minted against this environment's account and used by something another
  environment of the same project deploys. `mint` and `rotate` store the secret
  in that environment's `secrets.yaml`; the apply here reads none.
  `serviceTokenHeldElsewhere` stays for a token another repository owns. In the
  space's install file a door adds `"secretEnvironment"` beside `"secret"`
  (space 0.3.2). Module authors: `ctx.storeSecret(key, value, { environment })`.
- **`zbc update --overwrite-module <name>[,<name>]`** (copy mode) takes this
  CLI's version of the kept modules named and leaves the rest kept.
- **`remote-provision`: `localCheck`**, a command run locally before the host is
  contacted; a non-zero exit stops the apply with nothing sent.
- `host-exec` hands a child the environment as it is now, not as the process
  started. `provision-core` exports `SHA256_HEX` and `sleep`; `vm` exports
  `daemonFor`, `inspect`, `Daemon`, `IncusInstance` and `INCUS_MAX_BUFFER` for a
  sibling module to build on.
- **No em dashes in the engine or the built-in modules.** Comments, messages
  and manifests only; a script matching a printed message on its dash (`… not a
  string — read it with ctx.outputValue`, a `cloudflare-api` hint) now finds a
  semicolon or a colon there.

## 0.27.1

### `cloudflare-access`: a token whose secret is kept somewhere else

0.27.0 required `serviceTokenSecret` on every instance with a
`serviceTokenName`. That is wrong for a token this environment only admits: a
gate on your hostname for a Worker another repository deploys, or a door for a
bridge whose secrets are another environment's. Putting the secret here would
copy a credential to readers with no use for it.

Such an instance sets `serviceTokenHeldElsewhere: true` in place of
`serviceTokenSecret`. The apply finds the token by name and stops if it does
not exist; `mint` and `rotate` are refused, because the token is made and
rolled where its secret is kept. Nothing changes for an instance that already
names `serviceTokenSecret`.

In the space's install file a machine door takes `"secretHeldElsewhere": true`
in place of `"secret"` (space 0.3.1).

## 0.27.0

### `cloudflare-access`: a service token is minted by an action, and its secret is stored, not printed

**Every instance that declares `serviceTokenName` must change before it applies again.**

An apply used to create the service token and print its client id and secret
once, for you to capture. It no longer creates the token, rotates it, or prints
or emits a secret. The `clientSecret` output is gone.

What to do, per instance with `serviceTokenName`:

1. Add `serviceTokenSecret: '<KEY>'`: the key in that environment's
   `secrets.yaml` under which the token's client secret is kept. Without it the
   instance is refused.
2. Make sure the secret is under that key:
   - **The token exists and you hold its secret:** put it there
     (`sops set`), or name the key it is already under.
   - **The token exists and nobody holds the secret:**
     `zbc run <env> <instance> rotate --yes`. The old secret stops working at
     once, so whatever uses the door needs the new one in the same sitting.
   - **A new token:** `zbc run <env> <instance> mint`.
   Commit `secrets.yaml` after `mint` or `rotate`.
3. Remove `rotate: true` if you have it; it is refused. `rotate: false` is
   still accepted and does nothing.
4. Replace anything that read the secret from the apply log or from
   `zbc apply --json` with a read of the key:
   `zbc secret get <env> <KEY>`. A Worker in the same environment names the key
   in `workerSecrets`.

An apply of an instance whose token does not exist stops and says to run
`mint`. An apply whose key is missing from `secrets.yaml` stops before calling
Cloudflare. `clientId` is still an output.

The space kit follows: each machine door in the install file
(`access.agent`, `telegram`, `texts`, `clients`, `leads`) needs a `secret`
beside `application` and `token`, the name its token's secret is held under.
An install with a door turned on is refused until it has one.

### `cloudflare-tunnel`: the run token is a declared secret

`runToken` was a plain output, written verbatim into `zbc apply --json`. It is
now a secret output: `[redacted]` in that file and in anything the engine
prints. An instance that imports it still receives the real value in memory.

- If you read `runToken` out of `--json`, set `runTokenSecret: '<KEY>'` on the
  instance, run `zbc run <env> <instance> store-run-token`, commit
  `secrets.yaml`, and read the key with `zbc secret get`.
- An `ephemeral: true` tunnel is refused before anything applies: recreating
  the tunnel changes its token under a cloudflared no apply reaches.

### An action can store a secret (`ctx.storeSecret`)

New, for module authors: an action may write one key of the environment's
`secrets.yaml` through sops. An apply cannot. See ADR-0023.

### Copy-mode `zbc update` no longer replaces or deletes what the project wrote

`zbc update` in a copy-mode project chose what to refresh by directory name. A
module the project wrote under a built-in's name (`d1`, before zbc had one), or
a built-in it had edited, was overwritten with zbc's, and every file in
`packages/infra/src/` that zbc does not ship was deleted, all with exit 0.

It now replaces or removes a file only when some version of zbc shipped it,
formatting and comments aside:

- A built-in-named module with a file no version of zbc shipped is kept whole
  and printed as `keep`. If you relied on `update` to reset such a module, pass
  `--overwrite-edits`.
- An edited file in `packages/infra/src/` stops the update before anything is
  written. Move the edit out, or pass `--overwrite-engine-edits`.
- Your own files beside zbc's are left in place and listed.
- A library a refreshed module imports that the project does not have is named
  with the `zbc add` that brings it.

A kept module stays at the vintage it was copied at while the engine under it
moves, so read the `keep` lines and check those modules still load.

### `cloudflare-api` gains exports the Cloudflare modules now import

`r2`, `queue`, `d1`, `cloudflare-email` and `cloudflare-tunnel` import
`apiTokenFor`, `apiTokenSchema` and `tokenScopeHint` from `../cloudflare-api`.
A subtree project gets the library with the modules. A copy-mode project gets
it from `zbc update` as long as its copy of `cloudflare-api` is unedited; if
you edited it, `update` keeps yours and the refreshed modules will not load
until you add the three exports or pass `--overwrite-edits`.

No instance needs changing: `apiToken` is optional on `r2`, `queue`, `d1` and
`cloudflare-email`, and every form accepted before still is.

### `cloudflare` can prove a deploy is what answers

Nothing to change in an existing instance. If you poll a health path after
`zbc apply` to see the new commit, `deployCheck: { path }` beside `deployIdVar`
now does it inside the apply and fails the apply when the Worker never names
the deploy. The module also emits `deployId`.

## 0.26.0

### `zbc init` no longer writes `.claude/settings.json` into an existing repo

The scaffolded settings grant Claude Code tool permissions (`bun`, `git`, `gh`,
…) and enable the `zbc` plugin. `init` used to write them in every mode; it now
writes them by default only for a greenfield project at the repo's top level. In
an existing Bun workspace, in a subfolder of another repo (`--dir`), or where
`.claude/` already exists, it skips them and says so. Pass `--claude` to get the
old behaviour, or `--no-claude` to skip them in any mode. A project already
scaffolded is untouched.

`init --dir <path>` is new: it puts the zbc project in a folder of its own, the
route for a repo that is not a Bun workspace. The subtree prefix is derived from
that folder (`deploy/zbc/vendor/zbc`); a project at the top level is vendored and
stamped exactly as before.

## 0.25.0

### The `inbox` app template is removed

`zbc add inbox` no longer resolves: the single-mailbox inbox Worker is gone from
the templates, with no alias left behind.

A project that already scaffolded it is untouched. `packages/inbox/` and its
three instance files are that project's own code, they keep deploying as they
did, and `zbc update` never looked at them. What ends is upstream: no fix to
that template will arrive.

What replaces it is `space`, below: a company's mail is one part of it. It is a
different application, not a newer inbox, so there is nothing to migrate
automatically.

### `space` is pulled, not copied

`zbc add space` and `zbc update space` vendor a whole application (a small
company's mail, chat and calls, calendar, forms and signed documents, clients
and knowledge, in one Worker) as a git subtree of its own public repository at
`vendor/space/`, on its own version tags. It is not in this package.

`.zbc-vendor.json` gains an `apps` entry recording the repository, the ref and
the commit pulled. Commit it, as you do the engine's stamp. A project that has
no engine stamp gets a file holding only `apps`, which `zbc apply` reads exactly
as it read the missing file.

## 0.16.4

### The package no longer carries the publisher's `node_modules`

**0.16.0 and 0.16.1 on npm are 302 MB unpacked across 2901 files.** They should
be 1.6 MB across 212. The `files` list ships `templates/`, `bun publish` packs
from disk, and nothing excluded `node_modules` — so a release cut from a machine
with the app templates installed carried every dependency under
`templates/apps/*/node_modules` to every consumer. The warehouse template alone
is 184 MB. Nothing failed, and the same publish run in CI produced the correct
1.6 MB package, which is why it went unnoticed across two releases.

Upgrading fixes it with no action on your side. Nothing that shipped was wrong,
only enormous: the CLI, the engine and all 26 module templates were present in
both packages and are present in this one.

### There is no 0.16.2 or 0.16.3, and releases now publish from CI

Both versions were published from a maintainer's machine, both reported success,
and neither ever committed to the registry. Every subsequent attempt at either
version is refused, from any credential:

```
409 Conflict: Cannot publish over previously staged version "0.16.2"
```

The cause is npm restricting tokens that bypass two-factor authentication for
direct publishing (https://gh.io/npm-gat-bypass2fa-deprecation). A publish from
such a token now stages and waits for a confirmation the token cannot give, and
the version is unusable from then on. Releasing therefore moved to the
`publish-npm` workflow, whose credential is the supported path. The tags
`zbc-cli-v0.16.2` and `zbc-cli-v0.16.3` in this repository name releases that do
not exist on npm; 0.16.4 carries everything both would have.

## 0.14.0

### An import naming an instance the environment does not contain is now a hard error

**If an instance file imports an instance whose own file is missing from the
environment directory — or does not `export default` it — `zbc apply` now fails
instead of running.** The message names both:

```
Instance "web" imports "main-db", which is not in packages/infra/environments/production
```

Before, this was two silent shrugs that compounded. The dependency sort dropped
the edge, so the importer could run first, and the apply loop then wrote
`undefined` into the context under that name. What the operator saw was a module
reporting a missing OUTPUT — "instance main-db doesn't emit databaseUrl" — for an
instance that was never there at all, which sends the reader to the wrong file.
No environment that applies today is affected: every import it resolves is one
the engine already found.

`zbc destroy` deliberately does **not** enforce this. An environment whose graph
has gone bad is exactly the one you need to be able to tear down, and refusing
there would strand every resource in it; destroy never needed the missing
instance's outputs, so the edge is skipped as before.

### `zbc destroy` may apply an imported instance, when a destroy asks for its output

A `destroy` used to receive `imports: {}` — the engine refused to look anything
up, on the theory that the imported instance might already be gone. Modules
worked around it: `cloudflare`'s destroy carried a swallowed catch around its
`apiToken` reference and fell back to a `CLOUDFLARE_API_TOKEN` in
`secrets.yaml`, which is a second copy of a credential `cloudflare-token` mints
fresh on every apply and never persists.

Now `ctx.output` answers during a destroy, and the engine applies the referenced
instance on demand to answer it — once per run, in dependency order, logged:

```
→ applying deploy-token (needed by web's destroy)
```

**Opt-by-use:** a destroy that never reads an import applies nothing. **But if
your worker instance declares `apiToken: { from, output }`, its teardown now
resolves that reference rather than reading `secrets.yaml`** — so the imported
instance's apply has to succeed for the destroy to proceed. Removing a
now-unused `CLOUDFLARE_API_TOKEN` from an environment that only kept it for
teardown is safe; keeping it costs nothing.

Two limits worth knowing, both deliberate:

- **A targeted `zbc destroy <env> <instance>` refuses to do this** and says so.
  A full-environment run tears down whatever it applied later in the same pass
  (an import sorts before its importer, so it sorts after it in reverse); a
  targeted run has no such pass, and the target filter exists precisely because
  a thing's dependencies are shared infra you did not ask to touch. Provisioning
  that infra and walking away is the same mistake with the sign flipped. Run the
  full destroy, or apply the imported instance yourself first.
- **If a full destroy aborts partway, something it applied on demand can outlive
  the run.** It was going to be torn down later in that same pass; the pass
  stopped. Re-running `zbc destroy <env>` finishes the job.

A `destroy` that wraps `ctx.output` in a `try`/`catch` — the shape the old
`cloudflare` destroy had, so the shape a fork most likely copied — swallows the
engine's request to apply the import, gets nothing, and takes its fallback. The
engine cannot stop that (nothing in JavaScript survives a bare `catch`), so it
notices afterwards and prints a warning naming the instance.

### An imported output that is an empty string, or not a string, is now refused

`cloudflare-api`'s `resolveRef` — the reviewed one, used for every Cloudflare
credential — has always required a non-empty string. `cloudflare`'s
`workerVars`/`workerSecrets`/`r2Bindings` and `cloudflare-email`'s
`workerName` accepted an empty one, and `fly`'s `flySecrets` accepted anything
at all and ran it through `String()`.
They now all use the strict reading: an output that is `''`, a number, or a
boolean fails by name instead of reaching a provider as an empty credential or
the text `"true"`.

**If you reference an output whose empty value is meaningful** — the `fly`
module's `ipv4`/`ipv6` are `''` when no address is allocated — that reference
now fails. No instance in this repo does. A module that genuinely wants the
empty answer asks for it: `ctx.output(ref, field, { allowBlank: true })`, which
is what `provision-core`'s `volatileEnvFrom` does, since "nothing to mint" is a
real answer there.

### Copy-mode repos: `zbc add` now backfills missing `packages/infra/src/` files

Three modules — `fly`, `cloudflare-api` and `provision-core` — now import
`../../src/context`, a file that did not exist before this release. In a
copy-mode repo `packages/infra/src/` is written once, by `zbc init`, so a repo
scaffolded on an older CLI has whatever `src/` shipped *then*, and `zbc add fly`
would have installed a module importing a file that is not in the tree.

`zbc add` now copies any missing engine file into `packages/infra/src/` before
installing a module, skipping every file you already have. **If you already ran
`zbc add` on 0.14.0 and got an unresolvable `../../src/context` import, re-run
the same `zbc add` and it will be written.** Subtree consumers were never
affected — `zbc update` refreshes `vendor/zbc/src` wholesale.

### `ApplyContext` gained `secret()` and `output()`; the three fields are unchanged

`secrets`, `imports` and `projectRoot` are still there and still mean what they
meant. One reading changed with them: a secrets.yaml key written `KEY:` with
nothing after it parses to `null`, and `ctx.secret` now treats that as the blank
placeholder it looks like (accepted under `allowBlank`, refused as empty
otherwise) rather than as a `null` handed to a module expecting a string. A custom module reading them directly keeps working. The two methods are
where the rules now live — "what is this secret", "what did the instance I
imported emit" — and a module that adopts them gets the engine's messages
instead of its own. `defineModule` supplies them, so a module body may assume
they exist whoever called `apply`.

## 0.13.0

### `WALGIT_PUBLIC` opens the host for `true`, not only for `1` — this widens access

**If your walgit deployment sets `WALGIT_PUBLIC` to anything other than `1`,
check it before upgrading.** A value of `true` previously left the host
token-gated; after this release it opens the host — reads, writes and ref-event
subscriptions all serve anyone, with no credential.

The variable was read three different ways. `/llms.txt`'s access claim used
`flagEnabled`, which accepts `1` **or** `true`; the ref-event socket and the
container's git auth each tested `=== '1'`. So a deployment spelling it `true`
published a manual telling agents that reads and writes need no credential,
while every clone, push and subscribe answered 401. All three now read one
`caps.publicAccess`, derived once in `shared/capabilities.ts`.

That is the correct reading of the operator's intent — they asked for public and
got a closed host lying about itself — but it is a widening, so it ships named
rather than silently.

What each value does now:

| `WALGIT_PUBLIC`                     | before                                     | after              |
| ----------------------------------- | ------------------------------------------ | ------------------ |
| `1`                                 | open                                       | open (unchanged)   |
| `true`                              | **closed**, while `/llms.txt` claimed open | **open**           |
| unset                               | closed                                     | closed (unchanged) |
| anything else (`yes`, `on`, `TRUE`) | closed                                     | closed (unchanged) |

The widening covers `true` only. The accepted vocabulary is unchanged — it is
still exactly what `flagEnabled` has always taken — so an unrecognised value
still reads as a token-gated host.

Unaffected if you set `WALGIT_PUBLIC=1`, leave it unset, or do not run walgit.

**Fail-closed is unchanged.** Public access is still an explicit opt-in and not
the absence of tokens: with neither tokens nor public configured the container
still refuses to boot, so a deployment that loses its secrets fails closed
instead of opening to the world.

### walgit's ref-event stream now needs both halves configured — this narrows

**If your walgit deployment sets `WALGIT_EVENTS_TOKEN` without
`WALGIT_EVENTS_URL`, the ref-event stream stops being served.** The socket path
was previously claimed on the token alone; it is now claimed on the same
`caps.events` the documents advertise from, which requires both.

That configuration never worked: the token is what claims the socket at the
edge, and the URL is where the container's `post-receive` announces. With only
the token a subscriber connected, was handed current refs, and then waited
forever, because the push path had nowhere to announce to. It now 404s instead,
and `/llms.txt` and the landing page stop offering a stream — which is the same
failure, said out loud, before an agent writes a client against it.

Set `WALGIT_EVENTS_URL` as well to keep the stream. Unaffected if you set both
(as this repo's own `agentgit` deployment does) or neither.
