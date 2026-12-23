# engine-credential-lifecycle: engine

**Consumers:** agent-lab, ceo, employee-hr, foothill-metabolic, leeandco, parley, radiolo, railmid, splown, varnick-app, web (11)  ·  **Deployed in production by:** ceo, employee-hr and web (applied or in use), parley (declared, and its documented way to deploy); the rest are runbook steps

Main now stores a shown-once credential from an action ([ADR-0023](../../adr/0023-a-credential-shown-once-is-stored-by-an-action.md)) and opens secrets, or mints with a root, through a Key Broker ([ADR-0024](../../adr/0024-the-private-key-of-a-recipient-can-live-in-a-broker.md)). What is left is where a credential may go and where it may come from.

## What they still need

| Need | Who | On main |
|---|---|---|
| Store into another environment's file from the tunnel and stored-token modules | ceo | the engine can, these two modules cannot |
| Store into a file of no environment, or another repository's | ceo, employee-hr, web | no |
| Store a value the operator already has or generated | ceo, employee-hr, leeandco, radiolo, railmid, splown, web | no command |
| A deploy token read from the run's environment | parley | no |
| An unattended reader of the broker that is not GitHub Actions | employee-hr | refused by design |

**The destination.** Each of ceo's six tunnel instances has a script that pipes the run token from the API into sops: four into another environment's file, two into files of no environment. All 19 `r2-keys` instances write elsewhere too, 15 to another environment and 4 to a file of none. web's Access client secret lives in another repository, so rotating it is a dashboard act and a `sops set` there. employee-hr copies a renewed grant between repositories by pipe.

**A value in hand.** ceo's `sops-put.sh` keeps the value out of argv, and dozens of its scripts call it. splown and leeandco pipe a generated key into `sops set --value-stdin`. That fails in a broker project whose file no machine key opens, unless an offline key is named for the one command, as radiolo's runbook does.

**The run's environment.** parley is public and wants no Cloudflare token in the repository, even encrypted; its README tells a stranger to deploy with one held "for that shell only". This is its whole reason for forking `cloudflare`.

## The interface, where implementations agree

The value never touches argv or a log, and goes to a named key in a named sops file. ceo's script and employee-hr's `sops.ts` share no code and agree on that. They differ only on the target, which is the open part.

## What it takes upstream

1. **`{ environment, key }` in two modules.** `cloudflare-tunnel` (`:118,489`) and `cloudflare-stored-token` (`:79-88,262`) call `ctx.storeSecret` with no destination. The engine takes one (`types.ts:99-102`; `engine/actions.ts:182-198`), and `cloudflare-access` shows the config form (`:250-261,1153`). Open: the stored-token `apply` proves the value it reads (`:282-294`), and would hold none.
2. **A secret written from stdin**, say `zbc secret set <env> <KEY>`. No subcommand does it (`commands/secret.ts:924-933`). The writer already handles a broker project with no private key (`engine/secrets.ts:93-121`).
3. **A file outside the environment.** `zbc secret open` reads any file (#303); nothing writes one. Open: should zbc ever write into another checkout?
4. **The deploy token from the environment.** `cloudflare` takes an import or `ctx.secret` (`:1258-1260,1568-1570`), which reads the file alone (`context.ts:29-39`). A root may already come from the environment (`engine/secrets.ts:78-79`; `cloudflare-stored-token/index.ts:221`). Minting from a broker-held root also keeps the file empty, but needs a broker. Open: one named key, or every key?
5. **The unattended reader.** The broker admits a signed-in person or a GitHub Actions run (`engine/key-broker.ts:125-150`) and refuses a service token (`packages/key-broker/src/broker.ts:321-326`), so employee-hr's scheduled job keeps an age key. Open: if that is the accepted answer, the docs should say it.
6. **Scrub holes.** A thrown non-`Error` is returned unchanged (`engine/secret-outputs.ts:97`); a credential in `workerVars` goes on wrangler's command line (`cloudflare/index.ts:1393`); an empty declared output warns that it is too short (`engine/secret-outputs.ts:123-132`).
7. **A credential as a file for a child process.** ceo's `private-files` and `cloudflare`'s own secrets file (`:1408-1442`) are two versions of one helper.
8. **A tunnel applied on demand** is refused because of `rotates: 'never'`, although applying it rotates nothing (`engine/on-demand.ts:239-252`).

Elsewhere: expiry, and tokens apart from an application ([cloudflare-access](./cloudflare-access.md)); turso's undeclared `authToken` ([turso](./turso.md)); stored credentials nothing revokes ([engine-undeclared-state](./engine-undeclared-state.md)); older engines and `keyBroker` ([distribution-drift](./distribution-drift.md)); secrets for scripts ([cli-gaps](./cli-gaps.md)).

## Closed since the last run

- **Storing a minted credential**, #239 and #240 (Access): ceo, leeandco, radiolo, railmid. radiolo deleted its log scraper.
- **An Access secret held elsewhere**, #243 and #244: ceo, web.
- **The Access client id beside the secret**, #249: not taken; radiolo and railmid have it vendored and file the id by hand.
- **The tunnel's run token**, declared secret and storable, #241: not taken (item 1).
- **A token minted once and kept**, #242: **no consumer uses `cloudflare-stored-token`.** agent-lab keeps the module it follows, and ten projects hold a deploy token no instance declares: cedarpad, crux, employee-hr, foothill-metabolic, leeandco (the space), lov, railmid, splown, varnick-app, web. None says why.
- **A root shared by projects**, `keyBroker.rootToken`, #298: cedarpad, ceo, claude-mitm-proxy, croft, games, lofi, railmid, web. agent-lab's `mint` still expects a root supplied by hand.
- **CI with no stored age key**, #291: ceo. Not foothill-metabolic, whose workflows pass one, nor varnick-app, which gives that key as a reason not to deploy from CI. lofi's workflow lacks the `id-token` permission and has never run.

## Evidence

- **ceo** (2ece5ca): `packages/infra/scripts/sops-put.sh:1-6`; `packages/intents/scripts/live/store-tunnel-token.sh:13`, `packages/infra/environments/ryzen-9/scripts/git/store-tunnel-token.sh:13` (two of six); `packages/infra/modules/cloudflare-tunnel/index.ts:8-13`; `packages/infra/modules/r2-keys/index.ts:55-92,408-441`; `packages/infra/modules/private-files/index.ts:5-29`; `.github/workflows/production.yml` (`id-token: write`).
- **employee-hr** (9d386e1): `apps/leave-guide/sources/lib/sops.ts:28-43`; `apps/leave-guide/sources/README.md:311-351`; `.sops.yaml:16-21` (the unattended reader).
- **parley** (2a58bf7; `cloudflare` divergent from 05af441): `packages/infra/modules/cloudflare/index.ts:467-475,1268,1576`; `README.md:284-285`; `CLAUDE.md:77`.
- **web** (59fc638; applied): `packages/infra/environments/production/web-access.ts:77-109`; `docs/runbooks/sending-email-as-zabaca.md:128-166`.
- **leeandco** (3d4d3a2): `docs/runbooks/space-install.md:62,67`; `packages/leeandco/scripts/vapid-key.ts:137`; `packages/infra/environments/space/workspace-install.json:16`.
- **splown** (d9669f9): `scripts/make-vapid-key.ts:5`; `docs/adr/0009-push-is-standard-web-push-signed-with-vapid-over-webcrypto.md:20`.
- **radiolo** (417c060): `packages/infra/environments/production/admin-access.ts:62-67,121`; `docs/runbooks/first-rollout-admin.md:102-111`.
- **railmid** (a78f08e): `packages/infra/environments/production/railmid-access.ts:73`; `docs/runbooks/admin-tokens.md:80-84`; `packages/infra/environments/production/railmid.ts:33-43`.
- **agent-lab** (1dfbb2b): `packages/infra/modules/stored-token/index.ts:38-59,138-158,209-247`; `docs/hosting.md:91-97`.
- **foothill-metabolic** (51c7423): `.github/workflows/preview.yml:37,96`, `production.yml:32`. **varnick-app** (11cb2f9): `site/README.md:26-31`. **lofi** (143f096): `.github/workflows/production.yml:13-15,25-28`.
- **Tokens without an instance:** no file under any consumer's `packages/infra/environments/` imports `cloudflare-stored-token`, and none of the ten declares its deploy token with `cloudflare-token` either.
- **main** at d450030. `engine/` and `commands/` are under `packages/cli/src/`; `types.ts` and `context.ts` under `packages/cli/templates/infra/src/`; `<module>/index.ts` under `packages/cli/templates/infra/modules/`.
