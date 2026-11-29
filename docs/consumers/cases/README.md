# Consumer cases

What zbc's consumers had to build themselves, mined from every repo in
[`../registry.json`](../registry.json) by the `consumer-mining` skill; derived,
so regenerate rather than edit, with evidence in `.consumer-survey/`. **Run
2026-11-29**, zbc main at `a38b837`: 21 consumers registered, 2 added this run
(radiolo, employee-hr, found by scanning every repository's tree for
`zbc.config.ts`), 20 surveyed with zbc as the baseline. foundry is retired and
varnick, the module-authoring repo and not the app registered as varnick-app,
is gone from its host; both are carried frozen at 2026-10-19. 18 per-consumer reports, each
adversarially verified: 166 findings checked, 110 amendments, 24 findings added
by verifiers.

## What the survey found

351 consumer modules, the two frozen consumers included: 197 current, 87
stale, 27 divergent, 40 novel. A module matching any revision of a built-in is
our own code (`current` if the newest, `stale` if older) and gets no case,
which removed 284 (81%). Two vendored copies of the `space` app: 1 current, 1
stale, neither edited.

22 cases: 19 kept, 3 added (engine-apply-scope, cloudflare-tunnel,
talos-kubernetes), none retired.

## Cases

### Engine and CLI

| Case | Consumers | Headline |
|---|---|---|
| [distribution-drift](./distribution-drift.md) | 21, all | Copy-mode `zbc update`, read from main's code and not run, re-lays modules importing a library it does not install; fifteen consumers run an unpinned CLI over what they vendored |
| [cli-gaps](./cli-gaps.md) | 11, and zbc's own repo | Six still call `sops` to put secrets in a child's environment; `zbc secret get` reads one key; local stand-ins and selective deploys have no surface |
| [engine-apply-scope](./engine-apply-scope.md) | 10 | Added. Ordering without applying, edges to another repo or environment, and instances a full apply must not take, all kept in comments and runbooks |
| [engine-credential-lifecycle](./engine-credential-lifecycle.md) | 7 | Six file a shown-once Access service-token pair into `secrets.yaml` by scrape, `--json` or by hand; three built-ins leave their credentials undeclared |
| [engine-verbs](./engine-verbs.md) | 7 | agent-lab and ceo declare actions, no built-in does; the acts still outside zbc need input per run and a gate that names its target |
| [engine-undeclared-state](./engine-undeclared-state.md) | 6 | Live resources no instance names; six of twelve built-in destroys log a failed delete and the engine prints success |

### Upgrades

leeandco is in seven of the nine, qom in five.

| Case | Consumers | Headline |
|---|---|---|
| [cloudflare](./cloudflare.md) | 13 | Seven independent read-backs that the Worker serves what was shipped; `apply` returns with no fetch |
| [d1](./d1.md) | 12 | Migrations before the deploy and `retain` closed by #193, taken by no consumer that needed them; left: DDL from a file, a backfill between additive columns |
| [cloudflare-token](./cloudflare-token.md) | 8 | Three roots that only mint leave `zones` unset, so grants cover every zone; an Access-only token is proven by `/tokens/verify` alone; nothing keeps a credential that outlives the apply |
| [cloudflare-zone](./cloudflare-zone.md) | 7 | Zone creation closed by #192; open: owning a few records in a zone others also write (ceo), and deleting first at a name another record holds |
| [cloudflare-access](./cloudflare-access.md) | 6 | `bypass` and `apiToken: { secret }` closed by #193; left: several hosts per application, standalone service tokens, Managed OAuth, retiring an application |
| [cloudflare-email](./cloudflare-email.md) | 5 | Two lineages forked for an imported credential and a zone by reference or name; ceo onboards sub-domains by script |
| [r2](./r2.md) | 5 | A bucket no teardown deletes closed by #193 (`retain`); open: an `apiToken` reference and lifecycle rules |
| [cloudflare-tunnel](./cloudflare-tunnel.md) | 1: ceo | Added. The first fork of this built-in: its token read from `secrets.yaml`, the run token kept out of outputs; main emits `runToken` as a plain output |
| [turso](./turso.md) | 1: foothill-metabolic | `migrationsDir` prints success without reading drizzle's ledger back, and a skipped migration once took `/admin` down; no command reads an instance's outputs without applying it |

### New modules

| Case | Consumers | Headline |
|---|---|---|
| [host-modules](./host-modules.md) | 4: cedarpad, ceo, claude-mitm-proxy, foundry (frozen) | Files, units and binaries on a machine the apply does not run on; carried: owning part of a file, checking the running process took a change |
| [gcp](./gcp.md) | 3: ceo, employee-hr, foothill-metabolic | A Google resource created as the account the same apply minted, and Google auth that is not a service-account key |
| [tailscale](./tailscale.md) | 3: ceo, varnick-app, foundry (frozen) | Auth keys minted only when a device needs one, the policy file converged whole, serve routes declared |
| [cloudflare-redirect](./cloudflare-redirect.md) | 2: qom, railmid | A zone's Single Redirects: two independent modules, split on removing or reporting undeclared rules |
| [incus](./incus.md) | 2: ceo, foundry (frozen) | The daemon end of `vm`'s remote target, one lineage, and a guest booted from a pinned image that `vm` cannot make |
| [talos-kubernetes](./talos-kubernetes.md) | 1: ceo | Added. A Kubernetes cluster from instance files: 50 declared instances over two modules, with credentials handed to tools as files |

### Parked

Recorded for the call against [CLAUDE.md](../../../CLAUDE.md)'s bar.

| Case | Consumers | Headline |
|---|---|---|
| [single-consumer-modules](./single-consumer-modules.md) | 4: ceo, crux, leeandco, varnick (frozen) | Cloudflare account membership, a required check on `main`, PostHog dashboards, Neon, OBS, varnick's never-run estate |

## Closed since the last run

Each line: what closed → the cases that record it.

- **#192** (`6064379`): `cloudflare-zone` creates an absent zone, `createIfAbsent` → [cloudflare-zone](./cloudflare-zone.md), [single-consumer-modules](./single-consumer-modules.md)
- **#193** (`cafe267`): d1 `migrationsDir`; `retain` on the instance ([ADR-0019](../../adr/0019-a-retained-instance-is-never-destroyed.md)); cloudflare-access `bypass` and `apiToken: { secret }` → [d1](./d1.md), [r2](./r2.md), [turso](./turso.md), [gcp](./gcp.md), [cloudflare-access](./cloudflare-access.md), [cloudflare-token](./cloudflare-token.md); in part [engine-apply-scope](./engine-apply-scope.md), [cli-gaps](./cli-gaps.md)
- **#194** (`896cb2e`): `space` as a vendored app, with a history reader and content audit for apps only → in part [distribution-drift](./distribution-drift.md)
- **#215** (`f686b67`): `zbc init --dir` and a derived subtree prefix → [distribution-drift](./distribution-drift.md)

## Reading order

[distribution-drift](./distribution-drift.md) first: ten cases link there.
Then the engine cases, which the module cases defer to, and the Cloudflare
upgrades together.

## Caveats

- **Frozen consumers** could not be re-read; varnick has never run.
- **False positives in `divergent`.** ceo's `d1`, `r2`, `cloudflare-api` and
  `cloudflare-access` score `divergent` on punctuation rewrites in comments
  and message strings alone.
- **The escape-hatch scan** read tests and fixtures when the reports were
  written: 148 of ceo's 218 lines, 14 of qom's 17. The collector leaves them
  out now, so the survey beside these cases lists 70 and 2.
- **`stale` does not say who wrote it first**: youbuzz's are the originals.
- **Some implementations are one lineage**, counted once as an interface:
  ceo's tailscale and incus daemon modules are foundry's, qom's
  `cloudflare-email` is leeandco's.
- **Deployed**, in a case, includes scripts outside zbc.

## For a human

1. **Live check:** does `bindings` reach the config a build redirect writes?
   web and crux deploy that way, untried
   ([cloudflare](./cloudflare.md)).
2. Where does a consumer's edit to vendored code go: in the prefix (railmid),
   a second tree (leeandco), in place (ceo)
   ([distribution-drift](./distribution-drift.md))?
3. Do other companies keep API tokens at rest, or share one account root
   across repos ([cloudflare-token](./cloudflare-token.md),
   [engine-credential-lifecycle](./engine-credential-lifecycle.md))?
4. Keep ADR-0017's `--yes` gate, or demand a typed value as crux and varnick
   built ([engine-verbs](./engine-verbs.md))?
5. Should `imports` stay the only edge? Three consumers left real
   dependencies undeclared to avoid applying them
   ([engine-apply-scope](./engine-apply-scope.md))?
6. May `apply` write a committed file such as `secrets.yaml`, or only an
   action whose result an operator commits
   ([engine-credential-lifecycle](./engine-credential-lifecycle.md))?
