# tailscale — new

**Consumers:** ceo, varnick-app, foundry (frozen at 2026-10-19)  ·  **Deployed in production by:** ceo declares `tailscale-authkey` (environment `mailhost`) and `tailscale-acl` (environment `tailnet`), applied by hand, not shown; varnick-app by its own installer, outside zbc; foundry applied all of it on ryzen-9 as of 2026-10-19

**Independence:** low. ceo's three modules are foundry's, by their own headers: each says it was copied from foundry's repo, with its tests, when that repo was retired. The lineage is established, not inferred from matching keys. So the interface count is unchanged from the last run; what changed is that the code is readable again and declared in a second repo. varnick-app shares no code with either.

## What they needed

Three things: an auth key minted in the apply only when a device is missing or offline, in place of a 90-day key in `secrets.yaml` that lapses unseen until a rebuild; the tailnet policy converged whole from the repo, guarded because it grants the access used to write it; and serve routes declared, not left only in tailscaled's state.

## The interface, from 5 implementations in 2 lineages

### Auth keys — ceo, foundry (one lineage)

Config `tags` (required), `checkHostname` (without it every apply mints), `expirySeconds` (900, at most 3600), `reusable` (false), `preauthorized` (true), `ephemeral` (false; Tailscale's device flag) and `description`; outputs `key`, `minted`, `tags`, `reason`. `key` is `''` when nothing needs enrolling, which is the steady state. A `remote-provision` instance takes it as `volatileEnvFrom`, on stdin. ceo's copy changed one thing: the `description` default names ceo's apply where foundry's named foundry's.

### The policy file — ceo, foundry (one lineage)

Config `policyPath`; outputs `tailnet`, `sshActions`, `changed`. It owns the whole HuJSON document, compares blind to key order and comments, validates server-side before the write, sends `If-Match` with the ETag this apply read, and refuses to drop the last ssh rule. No `destroy`.

Only ceo: the policy sits alone in its own environment, applied by name and never with another, so that no other apply can change who reaches what. foundry's authkey instance imported the policy for ordering; ceo's cannot, across environments, and its comment says the tag already has an owner. That edge is [engine-apply-scope](./engine-apply-scope.md)'s. The same OAuth client is in both environments' `secrets.yaml` ([engine-credential-lifecycle](./engine-credential-lifecycle.md)).

### Serve routes — foundry (frozen), varnick-app (independent)

foundry's `tailscale-serve` converged one `(port, path)` through `host-exec` and read the status back; ceo did not carry it over. varnick-app's peer installer publishes one port to a unix socket with `tailscale serve`, beside a systemd user unit it writes. They agree on four rules: own one route, not the node's serve config; never over Funnel (varnick-app fails closed when it cannot read Funnel as off); read the status back as JSON; match by port. varnick-app also takes its route down, which foundry did by hand, and refuses a port that points anywhere else.

claude-mitm-proxy, counted in the last run, removed its terminal capability and the serve mounts with it. Its one lasting finding: a serve mount on a port another daemon listens on leaves that daemon deaf to the tailnet, so a route needs a listener check.

### The door — ceo, foundry (one lineage)

`tailscale-core`, a library: the OAuth exchange, the API root and `oauthFields` (`tailnet`, `clientIdSecret`, `clientSecretSecret`) spread into both schemas. Each apply trades a non-expiring client for a one-hour bearer. Scopes: `auth_keys` and `devices:core:read` for keys, `policy_file` for policy.

## What it takes upstream

Main has no Tailscale module or library; the word appears under `packages/cli/templates/infra/` and `packages/cli/src/` only in comments (`src/commands/add.ts:28`, `engine/secret-outputs.ts:36`, `vm/index.ts:504`, `src/types.ts:64`) and tests.

- **`tailscale-authkey`**, a new module. Main already ships the receiving half: `provision-core`'s volatile values and its comments naming "the authkey module" (`provision-core/index.ts:18-27,132-147`). Against the consumers' version: declare `secretOutputs: { key: { rotates: 'each-apply' } }`, which neither copy does; rename `ephemeral`, which reads as zbc's flag; drop the consumer-named `description` default. The steady-state `''` is under `MIN_REDACTABLE_LENGTH` (`engine/secret-outputs.ts:40,118-125`), so each mint-free apply would warn "too short to redact": [engine-credential-lifecycle](./engine-credential-lifecycle.md) decides whether an empty declared value is no credential.
- **`tailscale-acl`**, a new module, resolving `policyPath` against `ctx.projectRoot` (`src/types.ts:101`) where both copies use `process.cwd()`. No module or engine file on main writes conditionally (`git grep -i -E 'if-match|etag|hujson'` is empty); `host-file`, the nearest whole-document converge, compares bytes locally (`host-file/index.ts:31-32`). The ssh guard assumes every box's only door is Tailscale SSH and has no override.
- **`tailscale-serve`**, a new host module through `host-exec`: the four rules, a listener check, and a `destroy` that turns the route off and re-reads. `host-exec` acts only on the applying machine (`host-exec/index.ts:107-119`); a route on another host is [host-modules](./host-modules.md)'s. A targeted destroy is refused for a retained instance (`engine/destroy.ts:59-65`).
- **`tailscale-core`** as a `kind: "library"` (ADR-0015), reading its client through `ctx.secret`; both copies index the raw secrets record.

Open: whether the policy's isolation is an environment per instance, as ceo has it, or an engine rule; and routes nobody declares ([engine-undeclared-state](./engine-undeclared-state.md)).

## Evidence

Main is `a38b837`. Bare `<module>/index.ts` is under `packages/cli/templates/infra/modules/`; `src/types.ts` under `packages/cli/templates/infra/`; `engine/` and `src/commands/` under `packages/cli/src/`. Consumer paths are under `.consumer-survey/repos/<id>/`.

**ceo** (`88a55e3`; novel by survey, paths under `packages/infra/`)

- Lineage: `modules/tailscale-authkey/index.ts:5`, `modules/tailscale-acl/index.ts:7`, `modules/tailscale-core/index.ts:30`; `zbc.config.ts:20-21`.
- `modules/tailscale-authkey/index.ts:7-32,157-177` (the `description` default at `:162`, `ephemeral` at `:165`, no `secretOutputs`); instance `environments/mailhost/vultr-authkey.ts:10-21` (the policy not imported, the second copy of the client `:10-12`); consumed at `environments/mailhost/vultr-exit-node.ts:30`.
- `modules/tailscale-acl/index.ts:9-32,151-163,186-198` (`process.cwd()` at `:163`); instance `environments/tailnet/tailscale-acl.ts:15-23`; the environment as a fence, `zbc.config.ts:20-21`.
- `modules/tailscale-core/index.ts:3-28,32-36,46,64,80-85`.
- No `tailscale-serve` under `modules/`.

**varnick-app** (`49249eb`): `scripts/remote/install-peer.sh:76-78` (the node's name from the status), `:81-118` (Funnel, failing closed), `:122-154` (where the port points), `:157-175` (publish), `:182-195` (take down), `:217-285` (the systemd user unit). Product code run on users' hosts; its zbc project declares none of it.

**claude-mitm-proxy** (`83a56a7`; not counted): `docs/adr/0026-the-terminal-capability-is-removed.md:3-6`, superseding its ADR-0022. The listener finding is from the last run (`966e36b`, since removed with the installer).

**foundry** (frozen at 2026-10-19; carried unchanged from that run). Novel, so no `nearestRev`: first written on 2026-08-04 (`abcd9380` authkey, `34a55fb9` acl), 2026-08-06 (`cf4a94ed` serve) and 2026-08-07 (`df9c7553` core).

- `packages/infra/modules/tailscale-authkey/index.ts:5-35,58-89,101-124,131-151,153-224` (the `description` default at `:160`); instance `environments/ryzen-9/vultr-authkey.ts:13-21`, importing the policy instance at `:20`, consumed at `vultr.ts:43,66-72` through `vendor/zbc/modules/provision-core/index.ts:126-141` and `vendor/zbc/modules/remote-provision/index.ts:125`; a tag without a policy owner refused at mint, `environments/ryzen-9-agent-isolation.test.ts:54-57`
- `modules/tailscale-acl/index.ts:7-30,34-96,102-117,131-145,158-210` (whole-document ownership at `:10-14`, `process.cwd()` at `:159-161`); instance `environments/ryzen-9/tailscale-acl.ts:26-31`
- `modules/tailscale-core/index.ts:3-31,33-52,59-92`
- `modules/tailscale-serve/index.ts:5-34,49-61,69-83,85-110,112-116,120-133,140-171,174-178`; `docs/adr/0016-tailscale-serve-is-declared-one-route-at-a-time.md:13-32`; route files from `cf4a94ed` to `4d50a4d8` (2026-09-09); the teardown `06cd9c65`, reverted with both reasons in `3eb836e7`, and the seam `845f59f1`, all on 2026-08-15; routes other repos own on the same node, `environments/ryzen-9-live-tailnet-routes.test.ts:410-414` and `:423-428,456`
- `LEARNINGS.md:852-858` (the OAuth client), `:889-893` (`connectedToControl`), `:898-907` (the 90-day key)
- The engine: zbc-core v0.12.0 (`CLAUDE.md:202-204`), with no `secretOutputs` in `vendor/zbc/src/types.ts:7-20`
- Keeping the modules: `CLAUDE.md:197-200`

**main**

- Declarers of `secretOutputs`: only `cloudflare-token/index.ts:237` and `gcp-service-account/index.ts:168`.
- The library kind: `docs/adr/0015-a-library-is-a-registry-kind.md`; `src/commands/add.ts:28` names foundry's `tailscale-core` as a precedent.
