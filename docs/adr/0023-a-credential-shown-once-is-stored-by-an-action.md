# A credential shown once is stored by an action, never by an apply

**Status:** accepted. Extends [ADR-0016](./0016-a-credential-is-an-output-the-engine-refuses-to-write-down.md) (a credential is an output the engine refuses to write down) and [ADR-0017](./0017-a-third-verb-and-a-value-typed-imports-edge.md) (the third verb). ADR-0016 covers the credential an apply mints and the same apply consumes. This covers the other kind.

A module's action may call `ctx.storeSecret(key, value)`. The engine writes that one key into the environment's `secrets.yaml`, encrypted as the rest of the file is, and the operator commits the file. The same call from `apply`, `destroy` or a readiness probe throws.

## What was wrong

Some credentials are shown once, at creation, and are needed afterwards by something that is not an apply: a CI job in another repository, a script, a daemon on a host. An Access service token's client secret is the plain case. Cloudflare returns it when the token is created and never again.

ADR-0016 has no place for it. A secret output is kept in memory and off disk, which is right for a token the next apply will mint again and wrong for one that will never be seen a second time. So the module printed it, and emitted it as an ordinary output on the one apply that minted it, and six consumers caught it there: two by scraping the apply log, one by reading `--json` with a script, three by copying it by hand into `sops`. Two more wrote modules of their own that shell out to `sops`, and take the environment's name as config because a module is not told it.

Each of those is the same act, done outside the engine: put a value the provider just returned into the file where this environment keeps its secrets.

## The decision

- **`ctx.storeSecret(key, value)` exists on every context and works in one.** The engine hands a writer to an action's body and to nothing else. Without a writer the call throws, saying that a secret is stored only by `zbc run`.
- **It writes through `sops`, with the value on stdin.** An encrypted file gets `sops set --value-stdin`; a missing one is created encrypted; a project with no `.sops.yaml` keeps its plain file plain, as `loadSecrets` reads it.
- **After it resolves, the same run reads the new value** with `ctx.secret(key)`.
- **The value is scrubbed from every message the run prints or throws**, as a secret output is, including the error of a write that failed.
- **The imports an action causes to be applied get no writer.** They are applies.
- **`rotates` stays on the module.** A module whose credential is stored this way declares `'never'`, and an `ephemeral` instance of it is refused as ADR-0016 already says.

A module that mints a shown-once credential therefore splits in two. Its action mints and stores. Its `apply` reads the stored key, verifies it, and converges everything else, and emits nothing that is the credential.

## What was rejected

**Storing from `apply`.** One command where this takes two, and that was its whole case. An apply runs in CI, where a changed `secrets.yaml` is discarded with the runner unless the workflow commits it, so the value would be lost in exactly the place applies mostly run. And an apply that rewrites a committed file is no longer the same when run twice.

**A general "write a file" surface.** The need is one key in one file the engine already knows how to read. Anything wider is a second way to change the repository from inside a module.

**Telling the module its environment's name**, so it could call `sops` itself as two consumers do. That keeps the encryption, the path and the plaintext handling in every module that needs them.

**Moving `rotates` to the instance**, so a preview tunnel could be ephemeral while production's is not. Nothing surveyed needs it, and a preview that must rotate can use a module that mints on every apply.

## Consequences

- First setup of such a module is two commands: `zbc run <env> <instance> mint`, commit, then `zbc apply`.
- An action that stores leaves a diff. The run says which file to commit; an operator who does not commit it has lost the credential with the checkout.
- `zbc run` in CI can store and will lose what it stored. Nothing refuses that; an action is run on purpose.
- `sops set --value-stdin` needs a `sops` recent enough to have it. `zbc secret request` still passes its value as an argument and is unchanged here.
- A module written against `ctx.storeSecret` does not load its action against an engine copy older than this one. `ensureApplyContext` adds the method to an older context that reaches a newer `defineModule`, not the other way round.
