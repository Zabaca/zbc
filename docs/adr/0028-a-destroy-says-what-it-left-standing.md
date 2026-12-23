# A destroy says what it left standing, and carries on past a failed one

**Status:** accepted. Changes what [`zbc destroy`](./0019-a-retained-instance-is-never-destroyed.md) does with a failure; `retain` is as it was. Changes one promise of [ADR-0017](./0017-a-third-verb-and-a-value-typed-imports-edge.md): an import a destroy applies on demand was torn down again in the same run, and now stays when the destroy that needed it failed.

## What was wrong

`zbc destroy` printed `destroyed` over resources that were still there. Six built-ins (`cloudflare`, `turso`, `d1`, `r2`, `cloudflare-email`, `fly`) caught a failed delete, logged it and returned, and `incus-storage-pool` returned without a word when it could not list pools. A rejected token, a dropped connection and a refused non-empty bucket all read as a teardown that worked. `turso` and `fly` reported every failure as "not found" or "already gone".

They swallowed for a reason: the engine stopped at the first `destroy` that threw, so one non-empty bucket left everything behind it standing.

## The decision

**A module throws when its resource is still there.** A resource that is already gone stays a success, and the module has to tell the two apart by what the provider says: an error code, a listing, or the tool's own "no such thing". What cannot be told apart is a failure.

**The engine carries on, past what is safe to carry on past.** When an instance's destroy fails, everything it imports, directly or through others, is left standing and not tried: it still stands, and it still needs them. That includes what sits behind an instance with no `destroy`, or a retained one. Every other instance is tried. At the end `zbc destroy` names each instance that still stands with its reason, prints no `Done.` and exits non-zero. Running it again is the way to finish: it applies on demand what the failed destroy needs, as before.

One failure no second run gets past: a destroy that reads an output its run cannot have (by name, or behind a credential that rotates `'never'`). Outputs are not kept between runs, so the instance is deleted in the provider by hand and its instance file removed, since a later destroy of the environment would be refused over it. The message says that instead of advising another run.

That includes what the run itself brought up. An import applied on demand for a destroy that then failed is not taken down, because the next run needs it, and it is often a credential minted minutes earlier. The final list says the run applied it and that it is live, also for one with no `destroy` of its own.

Only `imports` holds anything. An order between two instances that no import declares was never protected: reverse dependency order does not promise one.

**A failed command is not a resource still there.** `wrangler delete` deletes the Worker, then lists KV namespaces, and with a token that cannot, exits 1 over a Worker that is gone. So after a failed delete `cloudflare` asks the Cloudflare API, and calls the Worker standing only when Cloudflare still has it, asked several times over a few seconds in case the answer trails the delete, or will not say (or the config gives no name to ask with); the message says which.

**A module removes only what its instance declares.** A `cloudflare-email` instance with no routing asks nothing of the zone's routing; one with routing removes the rules of the addresses it declares, leaves and names any other `zbc:` rule on its domain, and resets the catch-all only if it declares `catchAll`.

**Routing is turned off by the last one out.** Email Routing is one switch for a zone, and several instances, and people in the dashboard, hang mail on it. After removing its own, a `cloudflare-email` destroy lists what is left, and turns routing off only when there is no enabled rule and no enabled catch-all. A rule zbc did not make counts: mail someone depends on is the same whoever wrote the rule. Routing left on for that reason is a success, like a queue left because it may hold messages, and the line names what still uses it. A listing that fails turns nothing off and is a failure. A second destroy finds routing already off, or looks again and turns it off if the last user has gone. A Worker that sends through routing alone and routing records pointed at another provider leave no rule and the API does not show them, so turning it off says what may stop.

**A module with several things to remove tries each** (`cloudflare-email`, `queue`) and names what stands in one error.

**An ephemeral apply goes past the deletes that used to be swallowed.** The same `destroy` runs before every apply of an `ephemeral` instance, and a preview whose bucket holds objects must not start failing there. A module marks the error of such a delete `Symbol.for('zbc.destroy.leftStanding')`; before an apply the engine prints it and goes on. An error without the mark, which is every one that already threw, stops the apply as it did.

The mark is written inline in each module, not imported: `zbc add` can put a new module into a project whose engine `src/` is older, and copy mode's `update` does not install a library that is new to the project, so an import would fail to load there.

## The two version mixes

The engine ships in the CLI; modules and `define-module.ts` ship in the project.

- **Newer CLI, older module.** The module still catches its own failure, so the engine cannot know of it and prints `destroyed` as before. The fix reaches a project when it takes `zbc update`.
- **Older CLI, newer module.** A failed delete now throws, so `zbc destroy` stops at that instance and exits non-zero, as it did for `queue` or `vm`. Nothing claims to be destroyed, and the instances behind it are not tried until the CLI is updated. An `ephemeral` instance is the exception: that CLI would fail the apply on the throw, so `define-module.ts` prints a marked error instead of passing it on when the context says the CLI does not handle the mark. Such a CLI therefore still reports an ephemeral instance destroyed over a refused delete, as before. A new module over an older `src/` has no such guard.

## What was rejected

**Stopping at the first failure.** Honest, but one non-empty bucket strands a whole environment, which is why modules learned to swallow.

**Carrying on past everything.** Destroying a token, a zone or a network that a surviving instance still uses can make the second run impossible, or take down what is left.

**A method on the context to report what stands.** An older CLI has no such method, so every module would carry the fallback, and returning normally there is the lie being removed.

**Failing an ephemeral apply over any delete left standing.** It is the stricter reading of `ephemeral`, and it would break previews that work today. It can be taken later on its own.

## Consequences

- A CI teardown that passed while leaving things behind now fails, and says what. That is the point, and it is in the CHANGELOG.
- A consumer's own module keeps whatever it did: one that throws now has the rest of the run continue, one that swallows is still reported destroyed.
- What a `destroy` deliberately leaves (a queue that may hold messages, a tunnel's DNS records) is not a failure; the module says so in its own line.
