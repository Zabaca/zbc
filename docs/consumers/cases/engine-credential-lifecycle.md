# engine-credential-lifecycle — engine

**Consumers:** agent-lab, ceo, employee-hr, leeandco, radiolo, railmid, web (7)  ·  **Deployed in production by:** radiolo (applied: the stored key names are in its `secrets.yaml`); employee-hr, leeandco, railmid and web declare the instances in production and file the credential by hand; agent-lab's and ceo's are operator procedures.

[ADR-0016](../../adr/0016-a-credential-is-an-output-the-engine-refuses-to-write-down.md) declares credential outputs and scrubs them from engine messages and `zbc apply --json`. Two needs remain.

## What they needed

### 1. Somewhere to put a credential the provider shows once

Six consumers put an apply-minted or shown-once value into a `secrets.yaml` outside zbc. All six file an Access service-token pair, and four take it from what `cloudflare-access` prints (`cloudflare-access/index.ts:962-966`, on create `:1266` and rotate `:1276`).

- **radiolo** wraps `zbc apply production <instance>`, captures stdout and stderr, takes the pair out of the two printed lines by regex and stores it, whatever the apply's exit status: a later step can fail after the token exists. Until that has run once, its runbook forbids a whole-environment apply, which would print the secret.
- **ceo** sends the apply's output to `/dev/null` and reads `clientSecret` from the `--json` file, which works only because the module declares no `secretOutputs`. One target file is in another repository's checkout. A second helper stores any value read on stdin, and several scripts use it.
- **railmid** and **web** copy the pair from the terminal; web's goes into another repo's file.
- **leeandco**'s own token module prints once with a hint to store both halves ([cloudflare-access](./cloudflare-access.md)); a script generates a key straight into `secrets.yaml`.
- **employee-hr** declines to mint in a module: "a declarative module cannot store that without writing back into sops". It mints by hand, pastes both halves, and tracks the token's expiry in a comment.

Modules that shell out to sops themselves are owned elsewhere: agent-lab's `stored-token` and ceo's `r2-keys` ([cloudflare-token](./cloudflare-token.md)), ceo's `neon` ([single-consumer-modules](./single-consumer-modules.md)), its tunnel-token scripts ([cloudflare-tunnel](./cloudflare-tunnel.md)), a secret handed to a child process ([talos-kubernetes](./talos-kubernetes.md)) and its auth key with no `secretOutputs` ([tailscale](./tailscale.md)).

### 2. One credential, two environments or two repositories

An apply sees one environment of one project.

- **agent-lab** keeps the account root out of its repo. Its runbook exports another repo's copy for one `zbc run … rotate --yes`, then unsets it, and its module falls back from `ctx.secrets` to `process.env`.
- **ceo** passes a root token as a process environment variable to a `production` apply and reads it with `process.env`, because CI decrypts `secrets.yaml` and must not hold it. It keeps three sops files outside any environment for that reason, and the same Tailscale OAuth client in two environments.
- **leeandco** keeps a second copy of its root token in `preview/secrets.yaml` "because zbc reads secrets per environment".
- **employee-hr** holds hand copies of two other repos' credentials, and moves a renewed grant between two repos' files by pipe, comparing a sha256 prefix on both sides.

By key name, a `CLOUDFLARE_ROOT_TOKEN` rests in ten consumers' environment files. Related, owned elsewhere: reading secrets out for a script, and credentials duplicated between foothill-metabolic and ceo ([cli-gaps](./cli-gaps.md)); a preview whose secrets are a copy of production's ([cloudflare](./cloudflare.md)).

## The interface, from six implementations

Where they agree: the value must reach `secrets.yaml` without passing through argv or a log. `sops set --value-stdin` appears at leeandco, radiolo, employee-hr and inside agent-lab's and ceo's modules; ceo's script decrypts, merges and re-encrypts because `sops set` takes the value as an argument. A miss means delete and mint again (leeandco, railmid).

Where they disagree:

| | Channel out of the apply | Target |
|---|---|---|
| radiolo | regex over the apply's stdout | own environment |
| ceo | `apply --json` | own environment, and another repo's |
| railmid | terminal, by hand | own environment |
| web | terminal, by hand | another repo |
| leeandco | terminal, by hand; a script for generated keys | own environment |
| employee-hr | none: minted outside the apply | own environment; a pipe to another repo |

`apply --json` is written only after the whole apply succeeds (`commands/apply.ts:96-114`), so it cannot carry a secret minted before a later failure, which is radiolo's reason for scraping.

## What it takes upstream

1. **A hand-off other than stdout.** main's `writeSecrets` is CLI code outside zbc-core and passes the value on `sops set`'s argv (`commands/secret.ts:51,71`). `zbc secret request` writes the file (`:183-185,272`), but only values a person types into a browser page; nothing takes an output. A module cannot write either: the context has no environment name (`types.ts:98-102`). Open: may `apply` write a committed file, or only an action whose result an operator commits?
2. **Declare the built-ins' credentials.** Only `cloudflare-token` (`:237`) and `gcp-service-account` (`:168`) declare `secretOutputs`, so three built-ins' credentials reach `--json` verbatim, unstarred in the catalog (`plugin/skills/zbc/modules.md:21-22,29,41`): `cloudflare-access`'s `clientSecret` (`:1002`, `''` unless the apply mints or rotates, `:1252`); `cloudflare-tunnel`'s `runToken` (the module's own items are in [cloudflare-tunnel](./cloudflare-tunnel.md)); `turso`'s `authToken`, full-access, minted every apply and never revoked (`turso/index.ts:108,166-168`; [turso](./turso.md)). Declaring `clientSecret` breaks ceo's `--json` capture, so it depends on item 1. Open: a declared value under 8 characters warns every run (`engine/secret-outputs.ts:118-125`); should an empty one count as no credential?
3. **Credentials across environments and projects.** `loadSecrets` reads one environment's `secrets.yaml` (`engine/secrets.ts:4-33`), `ctx.secret` only that map (`context.ts:28-50,138-139`), and nothing in the engine or `templates/infra/src` reads `process.env`. Either `loadSecrets` merges a list of files, or `ctx.secret` falls back to `process.env`, as agent-lab's and ceo's modules already do: a policy call, since it makes every key overridable from the shell. An import is within one environment (`CONTEXT.md:42`; `engine/resolve.test.ts:87-96`). `cloudflare-access`'s `apiToken: { secret }` (#193; `:105-108`) crosses no environment. Nothing stops a preview and a production `gcp-service-account` sharing a `serviceAccountId` but a doc comment (`gcp-service-account/index.ts:130-134`).
4. **`rotates: 'never'`**, declared by no built-in. `cloudflare-access` ("created once, thereafter REUSED, never rotated", `:74`) has no `destroy` (`:77`), so it is already refused as ephemeral (`engine/resolve.ts:112-120`). `cloudflare-tunnel` has one, and what an ephemeral tunnel does to its run token is told in [cloudflare-tunnel](./cloudflare-tunnel.md). `'never'` would refuse that (`engine/resolve.ts:133-145`), and would also arm the on-demand refusal (`engine/on-demand.ts:231-244`), which is how an irreversible action applies its imports (`engine/actions.ts:132`), though neither module rotates on re-apply. Open: should that refusal fire then? Should `rotates` move from the module to the instance?
5. **Two scrub holes.** `redactError` returns a thrown non-`Error` unchanged (`engine/secret-outputs.ts:91-92`). A declared credential named in `workerVars` goes onto the `wrangler deploy` command line (`cloudflare/index.ts:670,725`).

Closed since the last run: none.

## Evidence

- **radiolo** (da9abf9; applied): `packages/infra/scripts/capture-admin-access-token.ts:20-26,41-42,120-129`; `packages/infra/environments/production/admin-access.ts:117`; `docs/runbooks/first-rollout-admin.md:16-19`.
- **ceo** (88a55e3; scripts): `packages/infra/scripts/store-clients-door-token.sh:13-14,35-38`; `packages/mail/scripts/sops-put.sh:2-4,20-24`; `packages/infra/environments/ryzen-9/scripts/save-secrets.sh`; `packages/infra/environments/production/croft-data-writer-key.ts:11-13`; `packages/infra/modules/r2-keys/index.ts:384-385`; `.sops.yaml:21,29,43`; OAuth client key names at `packages/infra/environments/mailhost/secrets.yaml:10-11` and `tailnet/secrets.yaml:1-2`.
- **railmid** (5c82972; declared in production): `docs/runbooks/admin-tokens.md:52-71`; `packages/infra/environments/production/railmid-access.ts:69`.
- **web** (c189ee7; declared in production): `packages/infra/environments/production/web-access.ts:82-86,101`; `docs/runbooks/sending-email-as-zabaca.md:125-137`; `packages/infra/environments/production/web.ts:43-49` (the reverse direction: a pair another repo's script stores here); module copy `packages/infra/modules/cloudflare-access/index.ts:769-772`.
- **leeandco** (eaa5958; declared in production): `packages/leeandco/scripts/vapid-key.ts:16,137`; `packages/infra/environments/production/leeandco-cli-service-token.ts:87-88`; `packages/infra/environments/production/leeandco.ts:194`; `docs/follow-ups.md:7`; root key names at `packages/infra/environments/preview/secrets.yaml:1` and `production/secrets.yaml:3`.
- **employee-hr** (efc8344; key names present in production's `secrets.yaml`): `packages/infra/modules/cloudflare/d1-access.ts:73-76`; `packages/infra/environments/production/<app instance>.ts:32,38-45,49-57,87-89`; `packages/infra/environments/production/<site instance>.ts:10`; `apps/leave-guide/sources/README.md:331-336`; `apps/leave-guide/sources/lib/sops.ts:28-43`.
- **agent-lab** (survey ref c97023f; operator procedure, no recorded run): `docs/hosting.md:91-96`; `packages/infra/modules/stored-token/index.ts:151,161`.
- **The root's reach**, key name `CLOUDFLARE_ROOT_TOKEN` in `packages/infra/environments/<env>/secrets.yaml`: cedarpad `production:24`, claude-mitm-proxy `production:1`, croft `production:2`, games `production:1`, lofi `production:1`, qom `production:2`, radiolo `production:1`, railmid `production:5`, web `production:3`; foundry `ryzen-9:5` (frozen at 2026-10-19). Whether any two hold the same token was not read.
- **main** at a38b837. `engine/` and `commands/` are under `packages/cli/src/`, `templates/` and `plugin/` under `packages/cli/`, `types.ts` and `context.ts` under `packages/cli/templates/infra/src/`, and a bare `<module>/index.ts` or `:NNN` after a module's name under `packages/cli/templates/infra/modules/`. ADR-0016 says what the scrub cannot reach (a module's own `console.log`) at `docs/adr/0016-a-credential-is-an-output-the-engine-refuses-to-write-down.md:41`.
