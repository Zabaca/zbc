# Consumer cases

What zbc's consumers had to build themselves, mined from every repo in
[`../registry.json`](../registry.json) by the `consumer-mining` skill; derived,
so regenerate rather than edit, with evidence in `.consumer-survey/`. **Run
2026-12-22**, zbc main at `d450030` (0.36.0): 23 consumers and zbc itself as
the baseline. Two were added (parley, splown, found by scanning every
repository's tree for `zbc.config.ts`), 21 were read, and foundry and varnick
(the module repo, not the app registered as varnick-app) are gone and carried
frozen at 2026-10-19. stiqr was shut down on 2026-12-07 and is history. Every
consumer read was reported on and each report adversarially verified: of the
findings kept, 138 were confirmed, 64 amended and 17 added by verifiers.

## What the survey found

387 consumer modules, the two frozen consumers included: 172 current, 157
stale, 17 divergent, 41 novel. A module matching any revision of a built-in is
our own code (`current` if the newest, `stale` if older) and gets no case,
which removed 329 (85%). Edited copies fell from 27 to 17 since 2026-11-29,
because ceo and railmid dropped forks once main took what they carried. Three
vendored or copied apps: 1 stale, 2 edited.

21 cases: 20 kept, 1 added (space), 2 retired (r2, cloudflare-tunnel).

**The finding of this run: main has closed much of what the last one named, and
few consumers have it.** Nobody uses `deployCheck`, `cloudflare-stored-token` or
`secret exec` yet. (Stale modules rose from 87 to 157, mostly in four subtree
consumers that have not pulled, and about half of that is main's
punctuation-only change, #245.) The next gain is as much in consumers updating
as in new modules, and [distribution-drift](./distribution-drift.md) is what
stands in the way.

## Cases

### Engine and CLI

| Case | Consumers | Headline |
|---|---|---|
| [distribution-drift](./distribution-drift.md) | 22, all but stiqr | Copy-mode `zbc update` no longer overwrites a consumer's work. Left: twelve set `keyBroker` over an engine whose type lacks it, thirteen run an unpinned CLI, and a squash-merged pull request breaks the subtree |
| [cli-gaps](./cli-gaps.md) | 20, and zbc's own repo | `zbc apply <env> a b` applies only `a` and says nothing. `secret exec` closed the largest need and nobody has taken it; reading outputs, selective deploys and stale scaffolds stay open |
| [engine-undeclared-state](./engine-undeclared-state.md) | 13 | A destroy says "destroyed" over failures it only logged. Access applications, tunnel records and dropped secrets are cleaned up by hand |
| [engine-apply-scope](./engine-apply-scope.md) | 12 | No ordering without applying, no edge to another repo or environment, no way to keep an instance out of a full apply; four say there is no dry run |
| [engine-credential-lifecycle](./engine-credential-lifecycle.md) | 11 | An action can now store a shown-once credential. Left: storing it in another environment's or repository's file, storing a value already in hand, a deploy token from the run's environment |
| [engine-verbs](./engine-verbs.md) | 8 | Actions are in use but take no input per run, so wipes and restores stay in scripts; the gate is `--yes` alone |

### Upgrades

| Case | Consumers | Headline |
|---|---|---|
| [cloudflare](./cloudflare.md) | 16 | Reading the deploy back closed by `deployCheck`. Left: building a known commit, proving a container rollout, build env, an offline check of the package's config, rate-limit ids tracked in comments |
| [d1](./d1.md) | 13 | railmid runs on `migrationsDir`, web on `retain`. Left: refusing an unmerged migration and proving none is pending. Six forks cannot delete a database; main's module can, unless the instance says `retain` |
| [cloudflare-token](./cloudflare-token.md) | 11 | Long-lived tokens, `zones` by id and bucket grants closed. Left: readiness of an Access token, same-named permission groups, a probe per instance |
| [cloudflare-access](./cloudflare-access.md) | 8 | The shown-once service-token secret closed. Left: one application over several hosts, standalone tokens with an expiry, the organisation, Managed OAuth |
| [cloudflare-zone](./cloudflare-zone.md) | 7 | Nothing closed: a few records in a zone others write, one hostname declared by two owners, taking over a held name, zone lookups that check no account |
| [cloudflare-email](./cloudflare-email.md) | 6 | `apiToken` and the zone by name or reference closed. Left: mail on a sub-domain beside a live apex, turning routing off, the SPF advice |
| [space](./space.md) | 2: ceo, leeandco | Added. ceo's copy differs in 389 files on purpose. Two fixes are in open pull requests, nothing carries the rest, and it has used migration and ADR numbers main would hand out next |
| [turso](./turso.md) | 2: foothill-metabolic, youbuzz | `migrationsDir` prints success without reading drizzle's ledger back; a new-database race main already fixed failed a consumer's preview apply |

### New modules

| Case | Consumers | Headline |
|---|---|---|
| [host-modules](./host-modules.md) | 4: cedarpad, ceo, claude-mitm-proxy, foundry (frozen) | Files and services on another machine, and now launchd |
| [gcp](./gcp.md) | 3: ceo, employee-hr, foothill-metabolic | A calendar owned by a just-minted service account, and Google auth without a service-account key |
| [tailscale](./tailscale.md) | 3: ceo, varnick-app, foundry (frozen) | Auth keys, the tailnet policy and serve routes; unchanged this run |
| [cloudflare-redirect](./cloudflare-redirect.md) | 2: qom, railmid | A zone's Single Redirects: two independent modules, both now applied, split on removing or reporting undeclared rules |
| [incus](./incus.md) | 2: ceo, foundry (frozen) | The daemon side, and a guest that boots a pinned image |
| [talos-kubernetes](./talos-kubernetes.md) | 1: ceo | Talos nodes and cluster workloads from instance files, 91 instances |

### Parked

Recorded for the call against [CLAUDE.md](../../../CLAUDE.md)'s bar.

| Case | Consumers | Headline |
|---|---|---|
| [single-consumer-modules](./single-consumer-modules.md) | 7 | Account membership, PostHog, Neon, OBS, a rented OVH server and varnick's estate; a required check on `main` now has two consumers; `vercel`, deleted here, still deploys youbuzz's production |

## Closed since the last run

Each line: what closed, then the cases that record it.

- **#235**: copy-mode `zbc update` keeps what the consumer wrote: [distribution-drift](./distribution-drift.md)
- **#236**, **#238**, **#247**: `apiToken` by import or named secret in five modules, `zones` by id, r2 `lifecycle`, `pruneCustomDomains`, an email zone by name: [cloudflare-token](./cloudflare-token.md), [cloudflare-email](./cloudflare-email.md); retired r2
- **#237**: `deployCheck`: [cloudflare](./cloudflare.md), in part [engine-apply-scope](./engine-apply-scope.md)
- **#239** to **#244**, **#249**: an action stores a secret (ADR-0023); `cloudflare-access`, `cloudflare-tunnel` and `cloudflare-stored-token` do: [engine-credential-lifecycle](./engine-credential-lifecycle.md), [cloudflare-access](./cloudflare-access.md); retired cloudflare-tunnel
- **#250**, **#318**: `zbc list --check`, and an undeclared config key is refused: [distribution-drift](./distribution-drift.md), in part [engine-apply-scope](./engine-apply-scope.md)
- **#308**: where a consumer's edit goes (ADR-0025): [distribution-drift](./distribution-drift.md), [space](./space.md)
- **#320**: `zbc secret exec`: [cli-gaps](./cli-gaps.md)
- **#323**, **#326**, **#328**: routes and bindings reach a config a build tool wrote: [cloudflare](./cloudflare.md)

## Reading order

[distribution-drift](./distribution-drift.md) first: a closed gap helps nobody
who cannot update. Then the other engine cases, which the module cases defer
to, and the Cloudflare upgrades together.

## Caveats

- **One author.** Every consumer here is worked by the same people and agents.
  "Independent" in a case means written without copying, not an outside
  company's evidence.
- **Copies counted once as an interface:** splown's infra is ceo's, ceo's
  tailscale and incus daemon modules are foundry's, qom's `cloudflare-email` is
  leeandco's.
- **`stale` does not say who wrote it first**: youbuzz's are the originals.
- **Applied, declared.** A case says "applied" only where the consumer's record
  shows it. No consumer was applied or changed by this run, and "read from code"
  marks what nobody ran.
- **Withheld from the survey files**, for repos that are not public: the code
  of escape hatches and the names of instance files.

## For a human

1. **Where does `space` live?** Its development moved into ceo's copy. Bring it
   back, or declare the split; either way reserve the numbers already used
   ([space](./space.md)).
2. Should `apply` refuse a second name, or accept several
   ([cli-gaps](./cli-gaps.md))?
3. May a destroy that failed to delete something exit 0
   ([engine-undeclared-state](./engine-undeclared-state.md))?
4. Should `imports` stay the only edge
   ([engine-apply-scope](./engine-apply-scope.md))?
5. Keep ADR-0017's `--yes` gate, or demand a typed value naming the target
   ([engine-verbs](./engine-verbs.md))?
6. **Live check, still open:** does `bindings` reach the config a build tool
   wrote? The code now says yes; no deploy has shown it
   ([cloudflare](./cloudflare.md)).

Answered since the last run: a consumer's edit goes in its own copy (ADR-0025),
and only an action may write `secrets.yaml` (ADR-0023).
