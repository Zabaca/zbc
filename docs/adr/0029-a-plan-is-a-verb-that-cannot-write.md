# A plan is a verb of its own, and it cannot write

**Status:** accepted. Adds a verb beside `apply`, `destroy` and [`run`](./0017-a-third-verb-and-a-value-typed-imports-edge.md). Nothing about what an apply does changes.

## What was wrong

There was no way to see what `zbc apply` would do. `zbc list <env> --check` reads every config and calls no provider. `cloudflare-zone` compared what is live against what is declared, but only inside an apply that then wrote. Projects made their own stand-ins: `kubectl diff --server-side` behind a hand-written read-only action, a `dig` comparison and a test that pins a zone's records, applying one instance at a time, and `wrangler`'s list of pending migrations ([engine-apply-scope](../consumers/cases/engine-apply-scope.md), need 4).

## The decision

**`zbc plan <env> [instance] [--only a,b] [--json]`** shows, for each instance an apply would run and in the order it would run them, what that apply would create, change (from what to what), delete, redeploy or leave alone.

**A verb, not a flag on `apply`.** A CLI older than the flag puts an unknown flag aside and applies (0.36.0 does), so `zbc apply production --plan` would deploy production on an old CLI. The same CLI refuses `zbc plan` as an unknown command and does nothing. `bunx` picks the CLI up unpinned in many scripts, so this decides it.

**A module may declare `plan`** beside `apply`:

```ts
plan(config, ctx) => Promise<{ steps: PlanStep[], outputs?: Partial<Outputs> }>
// PlanStep: { action: 'create' | 'change' | 'delete' | 'redeploy' | 'keep' | 'unknown', what, from?, to?, why?, every?, applyFails? }
```

That is the whole interface. `ctx` is the context `apply` gets, so the code that reads a provider and decides is one function that both call: a module's `apply` reads, decides and writes, and its `plan` reads, decides and describes. A comparison written twice drifts.

**What the engine cannot tell, it says it cannot tell.** An instance is `unknown`, never "no change", when its module has no `plan` (or the project's vendored engine predates it and drops it), when the plan throws, a failed read included, when it needs an output that only an apply produces, or when it tried to write. An `unknown` step does the same for one part of an instance. An apply stops at the first failure; a plan goes on, so one run shows all of them.

**Outputs that are already true cross the edge.** A plan may return the outputs an apply would certainly emit (an existing zone's id, a bucket's name). An importer reads those. Any other is unknown, and reading it throws an error marked `Symbol.for('zbc.plan.unknownOutput')`. A declared secret output never crosses: the engine drops it. An `ephemeral` instance has none, since apply makes it anew.

**What every apply does is told apart from a difference.** A minted token is rolled and a Worker deployed again by every apply, so an environment with either would read "would change" forever and hide the change that matters. Such a step is marked `every`, an instance with nothing else is `every-apply`, and both the text and `--json` name what differs before it. A value that cannot be compared (a Worker secret, its code) is such a step and never `keep`. A `delete` is a difference however often an apply makes it (an `ephemeral` instance's data goes each time), so it is always `change`.

**That an apply would fail is a field.** A step where it would stop, or an instance whose config it refuses, carries `applyFails`, and `--json` lists them in `summary.applyWouldFail`, so a script need not read the words. It covers what a plan can foresee, not a promise that the rest succeeds.

**Writes nothing, by what planning is given**, not by each module's care:

- The engine calls `plan` and nothing else: no `apply`, `destroy`, `ready` or action, and no import is applied on demand. No token is minted or rolled, because only an apply does that.
- While the project's code runs, requests only read (`GET` and `HEAD`, through `fetch`, `undici`, `node:http`, `node-fetch` and `isomorphic-fetch`; Bun answers the last two, `undici` and `ws` itself, over an installed package and under its `next/dist/compiled/*` aliases, so each is held by name, as is the `ClientRequest` of `node:_http_client`, which in Bun is not `node:http`'s). Starting a process (but for the git reads below), writing a file, opening a socket, a connection, a database or a worker, and ending the run are refused. Bun copies a builtin's named exports when something first imports it and has no `syncBuiltinESMExports`, so the CLI's entry file puts the wrappers on before it imports anything else, and a module's own `import { writeFileSync }` is the wrapped one.
- That holds as `zbc.config.ts` and the instance files load, not only inside `plan`. A name made by a command (`execSync` with a fallback in a `catch`) would otherwise be the fallback here and the real one in an apply, so a refusal a file swallows at load makes the whole plan `unknown`. A file that does not load, its own refusal included, is named first with why (`notLoaded`) and not planned; the files that load are planned and the result is `unknown`. A file that imports a failed one fails with it, but that is not all that two files can share: one that catches a dynamic import of a failed file, or reads an object the failed one had half made, loads with whatever it fell back to, and nothing counts it. So the plan says the others are planned as they loaded and may differ, and its last line says it is not the whole environment. What is printed then goes to stderr, redacted.
- `zbc plan` never takes the hold off once a plan is made, so work a plan left running cannot write either. Secrets are opened before the hold, and where the Key Broker holds the root token a person's sign-in is taken then too, because each brokered call would otherwise start `cloudflared`. Opening them through a broker adds its line to the broker's log, as any read of the file does.
- One read that is spelled as a `POST` is let through, matched whole: the SQL that reads D1's migration ledger.
- **A plan starts processes at two points and no other.** Opening the secrets, before the hold: where a Key Broker opens them or holds the root token for a person, `cloudflared access token`, and `cloudflared access login` (which opens a browser) when no sign-in is cached; where the file is opened with the person's own age key and `SOPS_AGE_KEY_CMD` names how to get it, that command. A CI run signs in to a broker by `fetch` and starts neither.
- **Once the hold is on, only git starts, for two sets of reads.** Those `requireMerged` makes, which are the ones an apply makes: `rev-parse --show-toplevel`, `remote`, `ls-remote --symref`, `cat-file -e`, `ls-tree` and `hash-object` (without `-w`), through `spawnSync`, each matched by its whole argument list. They run what git itself is configured to run: ssh, a credential helper, clean filters. `core.fsmonitor` is off for them, git prompts for nothing, takes no optional lock and fetches no object a partial clone lacks; ssh may still ask for a key's passphrase at the terminal, as in an apply.
- **A file's own reads** (stamping a commit id is common, and refusing it left such a file unplanned). **A read is let through only where plan's answer is surely an apply's**: one that might answer otherwise is refused, and counted like any refusal, so a file that catches it cannot leave a fallback looking sure. The reads are `rev-parse`, `describe` without `--dirty` (it writes the index) and `status --porcelain`, through `spawnSync`, `execFileSync`, `Bun.spawnSync`, or `execSync` with a line that is one such command and nothing a shell would read further, which is then run with no shell. Each is matched by its whole argument list (`engine/git-reads.ts`) with no option before the verb, and run with `--no-pager`, `core.fsmonitor` and `core.hooksPath` off, with no optional lock, no lazy fetch and no transport, giving back what the file's own `stdio` would. Refused: any `GIT_` variable in the environment it would run in, but those no read answers differently for (an editor, a pager, identities, the network's) and the settings files the CLI itself was given; a `PATH` on which another `git` comes first than the one found without relative folders, `node_modules` or the project; comparing the working tree (`status`) where a tracked file has a configured filter or the index has a submodule, since both start programs or other settings; and a read that fails in a partial clone, where an apply could have fetched. `log` and `config --get` are not among them: a setting changes what each prints, and `config` can hand out a credential. Everything else that would start a process is refused, and the refusal says what is let through and where to put the rest.
- What the merged check's allowance does not cover: a project's own module can ask for an allowed read with an `env` of its own (a `PATH` with another `git` on it, `GIT_TRACE` naming a file to write, `GIT_CONFIG_*` naming a program for git to run), or with an argument whose `toString` answers differently the second time; a clean filter such as git-lfs may write into `.git` as `hash-object` runs it; and a git that does not read `GIT_NO_LAZY_FETCH` (any before 2.45.0, but for the May 2024 releases 2.39.4, 2.40.2, 2.41.1, 2.42.2, 2.43.4 and 2.44.1) ignores it, so a partial clone could fetch.
- `ctx.storeSecret` throws, and the secrets handed out are a frozen copy.
- A refusal is recorded, so a module that catches the error and reports no change is reported `unknown` all the same.
- The run starts as a failure: a plan that never answers ends it with exit `1` and a line saying so.

**This is not a sandbox**, and the output promises only that nothing was applied. It guards against a module's mistake, and against a fork or an own module that did not think about planning: modules are the project's own code and `apply` already runs them with its secrets. Known to stay open: `Bun.fetch` (also as `import { fetch } from 'bun'`) and `Bun.WebView`, both read-only properties of Bun; `@vercel/fetch`, which Bun answers with `Bun.fetch`; native code (`bun:ffi`, a native addon); a builtin re-bound through internals; and what runs before the CLI, such as a `preload` in `bunfig.toml`. Two that no known library does: after `delete require.cache['node-fetch']`, a new `require` gets the unheld version; and `new request.constructor(url, { method: 'POST' })`, taken from an allowed `GET`, gets out.

**No secret is shown.** Every value in the environment's `secrets.yaml`, and of an environment variable named like a credential, is removed from everything a plan prints and from the JSON, module logging included (which goes to stderr). It is matched as written: a value under four characters, or one a module encoded (base64, a URL, JSON escapes), is not recognised. A Worker's secrets are reported by name: Cloudflare never returns a value, so whether one changed is not known, and the plan says so.

**Exit codes:** `0` an apply would change nothing, `2` it would do something (`change` or `every-apply`), `3` something could not be told (whatever else), `1` the plan did not run. A redeploy may ship new code, so `every-apply` is not `0`; a script that wants the difference between the two reads `result` in `--json`. `3` wins over `2` because a script that sees `2` may take the listed changes for all of them.

## A token for reading

A plan cannot mint, and the common wiring takes a module's token from a `cloudflare-token` instance, whose value exists only during an apply. That module itself is planned with the root token, which only lists permission groups, zones and tokens (all a Key Broker lets its root be asked). Without a way round, the modules behind it could never be planned. So the Cloudflare modules plan with, in order:

1. `CLOUDFLARE_PLAN_TOKEN` (environment variable or `secrets.yaml`), for everything, when set. A token that can only read is the right one.
2. The instance's own credential.
3. `CLOUDFLARE_API_TOKEN`, when the instance's own exists only after an apply.

The permission names the documentation lists for one are taken from Cloudflare's documentation and have not been tried against an account.

A read-only one needs no new mechanism: a `cloudflare-stored-token` instance with read permissions, stored under that key and made once by its `mint` action. The "can't tell" line names that step.

The plan says which stand-in it read with. A token other than the apply's can see less, so where Cloudflare answers "may not see it" the same as "is not there" (the zone list), absence under a stand-in is `unknown`. This is a Cloudflare convention, held in `cloudflare-api`; the engine knows nothing of it.

The Access lists do this under any token, the apply's own included: applications, identity providers, service tokens and reusable policies answer success with nothing in them to a token that may not read them (seen on 2026-12-23 with a token holding no Access permission). So an Access plan says "to create" only after a read that does refuse has answered clearly: the list of short-lived certificate authorities for applications, and a read of an id nothing has for policies, identity providers and service tokens. A read of an application by id is not one of them, though Cloudflare's schema gives it the same permissions: that token is answered "no such application". With a token that may read them (2026-12-23), the list answers a list and each id nothing has answers 404 with code 12135; where the answer is anything else, the plan says "can't tell", which is the safe direction.

An apply asks the same before it creates one. In the schema every permission that may create may also list, but a permission just granted lags, and a create sent after an empty list can arrive once it works. So a refusal, a rate limit or a server error is waited out and then fails the apply, and the list is read again before anything is made. Nothing else stops an apply: an answer the plan would not accept does not, so a change in what a permitted token is answered costs a plan and not an apply.

## The version mixes

- **Newer CLI, older module or vendored engine:** no `plan` reaches the engine, so the instance is `unknown`.
- **Older CLI, newer module:** `zbc plan` does not exist there. `apply` is unchanged.
- **A newer module beside an older `cloudflare-api`** (`zbc update` keeps a module the project edited): the modules reach the plan helpers through the namespace, so they still load, `apply` is unchanged and the plan is `unknown`.
- **The `cloudflare` module gained no sibling.** A module copied in by itself has no sibling it did not have before (`zbc update` adds the libraries refreshed modules import, but only when it is run and only for modules it replaces), so one new import could stop every Worker apply in a copied project that lacks it. It repeats the few lines that choose the token.

## What was rejected

**Running `apply` with writes turned off.** No module would need new code, but an apply reads what it just wrote, shells out to tools and mints what it needs, so most would fail halfway and the rest would report what the refusal left, not what would happen.

**A separate process under an operating system sandbox.** Real containment, and different on every system a consumer runs, for code the project already trusts with its secrets.

**Minting a read token for the plan.** It is a write.

**Predicting every output from config.** Only the module knows which are certain; the engine guessing would turn "unknown" into a wrong answer.

## Consequences

- A Worker is always a `redeploy` marked `every`: an apply uploads it each time, and the code, vars, bindings, crons, Durable Object migrations and secret values are not compared.
- A Worker's plan reads the config a deploy would read: the one a build left and pointed `.wrangler/deploy/config.json` at, else the package's own. With `build` set, an apply writes a new one first, so routes and custom domains are `unknown`. It does not check whether another Worker holds a route it would claim (wrangler refuses that one at apply).
- A minted token's update sends its name and policies. An IP restriction, an expiry, a start date or a disabled status is `unknown`: Cloudflare's reference does not say whether leaving it out keeps it.
- With `requireMerged`, a `d1` plan runs the apply's own check with reads alone: apply's one write in it, a `git fetch` when the main branch's newest commit is not in the checkout, is left out, and the plan is then `unknown` with "run git fetch". The branch as last fetched is not used instead: it could pass what an apply refuses. A refusal is `applyFails`, naming the files.
- An Access apply sends the whole application, and Cloudflare's API reference does not say a field left out keeps its value. A plan reports a setting made in the dashboard and not declared as `unknown`.
- A module without `plan` keeps the environment at exit `3` until it has one.
- A new module that reaches a provider owes a `plan` that shares its `apply`'s reading and deciding.
