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
// PlanStep: { action: 'create' | 'change' | 'delete' | 'redeploy' | 'keep' | 'unknown', what, from?, to?, why? }
```

That is the whole interface. `ctx` is the context `apply` gets, so the code that reads a provider and decides is one function that both call: a module's `apply` reads, decides and writes, and its `plan` reads, decides and describes. A comparison written twice drifts.

**What the engine cannot tell, it says it cannot tell.** An instance is `unknown`, never "no change", when its module has no `plan` (or the project's vendored engine predates it and drops it), when the plan throws, a failed read included, when it needs an output that only an apply produces, or when it tried to write. An `unknown` step does the same for one part of an instance. An apply stops at the first failure; a plan goes on, so one run shows all of them.

**Outputs that are already true cross the edge.** A plan may return the outputs an apply would certainly emit (an existing zone's id, a bucket's name). An importer reads those. Any other is unknown, and reading it throws an error marked `Symbol.for('zbc.plan.unknownOutput')`. A declared secret output never crosses: the engine drops it. An `ephemeral` instance has none, since apply makes it anew.

**Writes nothing, by what planning is given**, not by each module's care:

- The engine calls `plan` and nothing else: no `apply`, `destroy`, `ready` or action, and no import is applied on demand. No token is minted or rolled, because only an apply does that.
- While planning, `fetch` sends `GET` and `HEAD` only. Starting a process, writing a file, opening a socket or a worker is refused. Bun copies a builtin's named exports when something first imports it and has no `syncBuiltinESMExports`, so the CLI's entry file puts the wrappers on before it imports anything else, and a module's own `import { writeFileSync }` is the wrapped one. `zbc plan` never takes the hold off once it is on, so work a plan left running cannot write either. Secrets are opened before the hold, and where the Key Broker holds the root token a person's sign-in is taken then too, because each brokered call would otherwise start `cloudflared`.
- One read that is spelled as a `POST` is let through, matched whole: the SQL that reads D1's migration ledger.
- `ctx.storeSecret` throws, and the secrets handed out are a frozen copy.
- A refusal is recorded, so a module that catches the error and reports no change is reported `unknown` all the same.

This is a guard against a module's mistake, and against a fork or an own module that did not think about planning. It is not a sandbox against code written to escape it: modules are the project's own code and `apply` already runs them with its secrets. `bun:ffi` and `bun:sqlite` are not wrapped.

**No secret is shown.** Every value in the environment's `secrets.yaml`, and of an environment variable named like a credential, is removed from everything a plan prints and from the JSON, module logging included (which goes to stderr). A Worker's secrets are reported by name: Cloudflare never returns a value, so whether one changed is not known, and the plan says so.

**Exit codes:** `0` nothing would change, `2` something would, `3` something could not be told (whatever else), `1` the plan did not run. `3` wins over `2` because a script that sees `2` may take the listed changes for all of them.

## A token for reading

A plan cannot mint, and the common wiring takes a module's token from a `cloudflare-token` instance, whose value exists only during an apply. Without a way round, the modules a surprise hurts most could never be planned. So the Cloudflare modules plan with, in order:

1. `CLOUDFLARE_PLAN_TOKEN` (environment variable or `secrets.yaml`), for everything, when set. A token that can only read is the right one.
2. The instance's own credential.
3. `CLOUDFLARE_API_TOKEN`, when the instance's own exists only after an apply.

The plan says which stand-in it read with. A token other than the apply's can see less, so where Cloudflare answers "may not see it" the same as "is not there" (the zone list), absence under a stand-in is `unknown`. This is a Cloudflare convention, held in `cloudflare-api`; the engine knows nothing of it.

## The version mixes

- **Newer CLI, older module or vendored engine:** no `plan` reaches the engine, so the instance is `unknown`.
- **Older CLI, newer module:** `zbc plan` does not exist there. `apply` is unchanged.
- **A newer module beside an older `cloudflare-api`** (`zbc update` keeps a module the project edited): the modules reach the plan helpers through the namespace, so they still load, `apply` is unchanged and the plan is `unknown`.
- **The `cloudflare` module gained no sibling.** `zbc update` adds no missing module, so one new import would have stopped every Worker apply in a copied project that lacks it. It repeats the few lines that choose the token.

## What was rejected

**Running `apply` with writes turned off.** No module would need new code, but an apply reads what it just wrote, shells out to tools and mints what it needs, so most would fail halfway and the rest would report what the refusal left, not what would happen.

**A separate process under an operating system sandbox.** Real containment, and different on every system a consumer runs, for code the project already trusts with its secrets.

**Minting a read token for the plan.** It is a write.

**Predicting every output from config.** Only the module knows which are certain; the engine guessing would turn "unknown" into a wrong answer.

## Consequences

- A Worker always reports `redeploy`: an apply uploads it every time, and whether the code differs is not read. An environment with a Worker never exits `0`.
- A Worker's plan reads the package's own wrangler config, not one a `build` would write, and does not compare vars or check whether another Worker holds a route it would claim (wrangler refuses that one at apply).
- A module without `plan` keeps the environment at exit `3` until it has one. That includes `cloudflare-token`, so the common environment reports `3` until it gets one, with everything else listed.
- A new module that reaches a provider owes a `plan` that shares its `apply`'s reading and deciding.
