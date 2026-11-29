# cloudflare-tunnel — upgrade

**Consumers:** ceo (1)  ·  **Declared in production by:** ceo, four instances; applied not shown

## What they needed

A remotely managed Cloudflare Tunnel with its ingress rules and proxied CNAMEs, declared in an instance file, under two conditions the built-in does not meet. The API token is a key in the environment's `secrets.yaml`, because the token it holds is a stored one, minted once from the account's root token with tunnel and DNS scopes; no instance mints it. And the connector's run token never becomes an output or a file written by the apply: the module header says "an output is logged and stored".

ceo rewrote the built-in to get both: 185 lines against main's 441, headed as adapted from zbc's module at 0.24.0. The run token is then fetched by four shell scripts, one per tunnel, which read it from Cloudflare's token endpoint with the instance's own API token and pipe it into a sops file. That write is in [engine-credential-lifecycle](./engine-credential-lifecycle.md). Three of the four files it lands in belong to an environment other than the tunnel instance's, because `cloudflared` runs on a host that environment describes; the edge between the two environments is in [engine-apply-scope](./engine-apply-scope.md).

## The interface, from 1 implementation

**Kept from main:** `accountId`, `tunnelName` as the converge identity, `zone`, `ingress` rules of `{ hostname, path?, service }`; `config_src: 'cloudflare'` only, and a refusal to adopt a locally managed tunnel; the `is_deleted=false` lookup; a hostname that already holds anything but a CNAME into `cfargotunnel.com` is a hard error; `destroy` deletes the tunnel and leaves the DNS records.

**Changed:**

| | main | ceo |
|---|---|---|
| `apiToken` | `{ from, output }` only | `{ secret }` only |
| Outputs | `tunnelId`, `runToken`, `hostnames`, `createdTunnel`, `changed` | the same without `runToken` |
| Run token on disk | optional `credentialFile` writes `TUNNEL_TOKEN=…` | not written; a note on creation names the script to run |

The header gives two reasons for the rewrite. The first, that the repo's engine predated `ctx.secret` and `ctx.output`, no longer holds: its engine copy now has both, and the module still reads `ctx.secrets[…]` directly. The second stands.

## What it takes upstream

In `packages/cli/templates/infra/modules/cloudflare-tunnel/index.ts`; bare line numbers are that file on main.

1. **Declare `runToken` a secret output.** It is a plain output (`:254`) and the module declares no `secretOutputs`; the only declarers on main are `cloudflare-token` and `gcp-service-account`. As it stands the engine does not redact it from messages, and `zbc apply --json` writes it verbatim. The module's own comment says "Stable for the tunnel's life" (`:253`) and its holder is a `cloudflared` outside the apply, which is what `rotates: 'never'` describes.
2. **Announce or refuse the ephemeral rotation.** The module defines `destroy` (`:420`), so an `ephemeral: true` instance recreates the tunnel and changes the run token on every apply. The engine's refusal for that case reads `rotates: 'never'` (`packages/cli/src/engine/resolve.ts:133-146`), which this module does not declare, so nothing fires. Main prints a restart note only when a `credentialFile` is set (`:405-410`).
3. **Accept `{ secret }` for `apiToken`.** Main takes `{ from, output }` only (`:111`). `cloudflare-access` takes either form (`cloudflare-access/index.ts:105-108`). The cross-module table of where each Cloudflare module takes its credential is in [cloudflare-token](./cloudflare-token.md).
4. **Check the zone's account.** The zone lookup matches by name and compares no account id (`:335-345`), unlike `cloudflare-zone` (`cloudflare-zone/index.ts:768-777`). ceo's copy has the same gap.

**Left open:**

- Whether a consumer who wants the run token out of outputs altogether is served by a secret output, or needs a way to omit it. A secret output still crosses an `imports` edge in memory; ceo's host reads the token from sops in another environment, where no import reaches.
- Whether `credentialFile` belongs in this module. Main's header argues it does because `host-file` cannot take content from an import (`:48-57`); ceo dropped it.

## Evidence

Consumer paths are under `.consumer-survey/repos/ceo/`; main is `a38b837`.

- **The module:** `packages/infra/modules/cloudflare-tunnel/index.ts:8-12` (adapted from 0.24.0; both reasons), `:14-16`, `:100` (`apiToken: { secret }`), `:104-109` (outputs), `:111-112` (`ctx.secrets`), `:116`, `:122`, `:128-129`, `:145-147` (zone by name, no account check), `:169` (the note), `:172-184` (`destroy`). The engine copy: `packages/infra/src/context.ts:138-144` (`secret`, `output`, `outputValue`).
- **Instances:** `packages/infra/environments/production/mail-tunnel.ts:9-11` (the stored token), `:15-20`, `git-tunnel.ts:27-32`, `intents-tunnel.ts:19-24`, `sandbox-tunnel.ts:27-32`. Two secrets serve the four.
- **The scripts:** `packages/mail/scripts/store-tunnel-token.sh:4-6`, `:15-22`; `packages/intents/scripts/live/store-tunnel-token.sh:15-20`; `packages/infra/environments/ryzen-9/scripts/git/store-tunnel-token.sh:2-4`, `:13`; `docs/problems/no-sandbox-that-sleeps-when-agents-idle/site/scripts/store-tunnel-token.sh:14-20`.
- **main:** `cloudflare-tunnel/index.ts:15-23` (remote only), `:111`, `:115-123` (`credentialFile`), `:251-259`, `:264-298`, `:381-403`, `:420-440`; `cloudflare-token/index.ts:237`, `gcp-service-account/index.ts:168` (`secretOutputs`); `cloudflare-tunnel/registry.json` ("The connector token is an output").
