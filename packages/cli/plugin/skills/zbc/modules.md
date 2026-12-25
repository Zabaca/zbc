# Built-in modules

The catalog of what `zbc add` can install. It is a map, not the manual: before
writing an instance, read the module's `index.ts` (`vendor/zbc/modules/<name>/`
in subtree mode, `packages/infra/modules/<name>/` in copy mode). The doc comments
on its `configSchema` are the manual, and `registry.json` names the secrets it
reads and the token scopes it needs.

**Kinds.** A *module* gets instances. A *library* is code that sibling modules
import as `../<name>`; it has no instance, and `zbc add` installs it
automatically. An *app* is a whole package scaffolded into `packages/<name>/`,
together with the modules it deploys through. A *vendored app* is pulled from
its own repository instead of copied, so it can be updated.

## Cloudflare

| Name | Kind | Converges | Outputs | Credential |
| --- | --- | --- | --- | --- |
| `cloudflare` | module | Deploys a Worker from a package's own `wrangler.jsonc` (assets, Durable Objects, Containers). The only *deploy* module. See [wiring.md](wiring.md) | `deployUrl`, `workerName`, `deployId` | `CLOUDFLARE_API_TOKEN`, or `apiToken: { from, output }` |
| `cloudflare-token` | module | Mints a scoped account-owned API token from a root token. R2 S3 credentials come with it. Has a readiness probe | `tokenId`, `tokenValue`*, `s3AccessKeyId`, `s3SecretAccessKey`* | `CLOUDFLARE_ROOT_TOKEN` (`rootTokenSecret`) |
| `cloudflare-stored-token` | module | A token minted once by `zbc run … mint` and kept in `secrets.yaml`, for a holder outside any apply (a laptop, another repository, a reader of one bucket). Bucket-scoped policies. Apply only proves it still works; `rotate --yes` rolls it | `tokenName`, `tokenId` | root token for the actions only (`CLOUDFLARE_ROOT_TOKEN`, or the command's environment) |
| `cloudflare-zone` | module | A zone's DNS records (authoritative, deletes gated) and settings (forward-only); creates the zone itself with `createIfAbsent` | `zoneId`, `zoneName`, `zoneStatus`, `zoneCreated`, `nameServers` (array), counts | `apiToken` ref, required |
| `cloudflare-tunnel` | module | A remotely-managed tunnel, its ingress and DNS records | `tunnelId`, `runToken`*, `hostnames` | `apiToken`, required: a ref or `{ secret }` |
| `cloudflare-access` | module | A Zero Trust application and its allow / service-auth policies, or a bypass for a path whose Worker authenticates every request itself | `appId`, `aud`, `teamDomain`, `clientId`, … | `apiToken` ref, or `apiToken: { secret }` |
| `cloudflare-email` | module | Email Service for a domain (beta): sending (SPF/DKIM/DMARC) and inbound routing rules. The zone is `zoneId` (an id or `{ from, output }`) or `zone` (a name, looked up; needs Zone Read) | `domain`, `addresses`, `dnsStatus`, … | `CLOUDFLARE_API_TOKEN` (extra Email scopes), or `apiToken` |
| `d1` | module | A D1 database, a versioned history (`migrationsDir`, wrangler's migrator, the ledger read back after it; `requireMerged` for merged files only) and idempotent schema (`statements`, `additiveColumns`). Has a readiness probe | `databaseName`, `databaseId` | `CLOUDFLARE_API_TOKEN` (D1: Edit), or `apiToken` |
| `r2` | module | An R2 bucket, with optional `lifecycle` expiry rules (the whole set is PUT each apply) | `bucketName` | `CLOUDFLARE_API_TOKEN` (R2 Storage: Edit), or `apiToken` |
| `queue` | module | A Queue and the Email Sending event subscriptions that fill it. `destroy` leaves the queue | `queueName`, `queueId`, `subscriptionIds` | `CLOUDFLARE_API_TOKEN` (Queues: Edit), or `apiToken` |
| `cloudflare-api` | library | API root, response envelope, `cf()` helper, errors | — | — |

\* declared secret output: redacted from logs and `--json`.

Pick `cloudflare-token` when the apply itself is the token's only user (it rolls the value every apply and keeps none), and `cloudflare-stored-token` when something outside an apply holds it and must keep working between applies.

A credential marked "`apiToken` ref" comes from a `cloudflare-token` instance
that this instance imports: `apiToken: { from: '<token instance>', output: 'tokenValue' }`.
`cloudflare-access` with `serviceTokenName` needs `serviceTokenSecret`, the
`secrets.yaml` key its client secret is kept under. A token another repository or
environment owns takes `serviceTokenHeldElsewhere: true` instead (or, for another
environment of the same project, `serviceTokenSecret: { environment, key }`, which
lets `mint` and `rotate` store into that environment's file): it is admitted
by name, and minted and rotated where its secret is kept. `serviceTokenClientId: 'KEY'`
has `mint` and `rotate` store the client id beside the secret, for a caller that is
not an apply and cannot read the `clientId` output. An apply never creates or
rotates that token and prints no secret: `zbc run <env> <instance> mint`
creates it and stores the secret under that key, and
`zbc run <env> <instance> rotate --yes` replaces it. Commit `secrets.yaml`
after either. A Worker that calls the protected app takes the secret by its
key in `workerSecrets`; there is no `clientSecret` output. Do not scrape an
apply's log for it.

`cloudflare-access` and `cloudflare-tunnel` also take
`apiToken: { secret: '<key>' }`, a key of `secrets.yaml`, for an environment
that mints no tokens.

Where the column says "or `apiToken`" (`d1`, `r2`, `queue`, `cloudflare-email`),
the field is optional and takes either form: `{ from, output }` for a minted
token, or `{ secret: '<key>' }` for another key of `secrets.yaml`. Use it when
the environment's `CLOUDFLARE_API_TOKEN` cannot do the job, such as a root
token that can only mint, or a second Cloudflare account. A refusal names the
token that was sent. `cloudflare-email`'s `zoneId` also takes `{ from, output }`
into a `cloudflare-zone` instance's `zoneId`.

## Other providers

| Name | Kind | Converges | Outputs | Credential |
| --- | --- | --- | --- | --- |
| `turso` | module | A Turso database (optionally `migrationsDir`, a drizzle history read back after it; `requireMerged` for merged files only) | `databaseUrl`, `authToken` | `TURSO_API_TOKEN` |
| `fly` | module | A Fly.io app deploy, for payloads that need raw inbound TCP | `appName`, `hostname` | `FLY_API_TOKEN` |
| `gcp-service-account` | module | A GCP service account plus a fresh key every apply, pruned to `maxKeys`. Has a readiness probe | `saEmail`, `saKey`*, `saKeyId` | `GCP_SERVICE_ACCOUNT_KEY` (`credentialSecret`) |
| `gcp-api` | library | Google REST root, RS256 JWT bearer grant, error shape | — | — |

## The host running apply

These converge the machine `zbc apply` runs on, or a machine it can reach.

| Name | Kind | Converges | Outputs |
| --- | --- | --- | --- |
| `host-dir` | module | A directory: mode, owner via `sudo chown` | `path`, `mode`, `owner`, `changed` |
| `host-file` | module | A file from inline content or a SOPS secret value | `path`, `changed` |
| `host-symlink` | module | A symlink. Refuses to replace a regular file | `path`, `target`, `changed` |
| `systemd-unit` | module | A user or system unit (service or timer) | `unit`, `changed`, `active` |
| `systemd-mask` | module | A masked user unit (needs a `reason`) | `unit`, `path`, `changed` |
| `docker-compose-stack` | module | `docker compose up -d` in a directory | `dir`, `running` |
| `vm` | module | An incus container or VM plus cloud-init for SSH | `name`, `type`, `sshUser`, … |
| `vm-provision` | module | The inside of an incus guest over `incus exec` (packages, files, units), digest-gated | `instance`, `digest`, `changed` |
| `remote-provision` | module | The same converge over SSH, for a machine this repo does not host | `host`, `digest`, `changed` |
| `incus-storage-pool` | module | An incus storage pool | `name`, `driver`, `changed` |
| `host-exec` | library | The one `exec` seam host modules shell out through (`withExec` in tests) | — |
| `incus-core` | library | `sudo incus` invocation and JSON reads | — |
| `provision-core` | library | Digest-and-marker logic so a second provision is a no-op | — |

`changed` outputs exist for sequencing. Import the instance whose change should
trigger a restart.

## App templates

| Name | What it scaffolds | Deploys through |
| --- | --- | --- |
| `secret-relay` | The project's own Secret Relay, which `zbc secret request` / `edit` need | `cloudflare` |
| `key-broker` | The project's own Key Broker: holds the age keys so no machine does, and opens `secrets.yaml` for a signed-in person or an allowed CI run | `cloudflare`, `cloudflare-access` |

An app template has no placeholders. Its per-project identity (`workerName`,
bucket bindings, vars) lives in the instance files you write for it, and
`zbc add <app>` prints them.

## The vendored apps

`space` is a small company's whole workspace in one Worker: mail, chat and
calls, a calendar, forms and signed documents, clients and knowledge. It is not
in the npm package. It is pulled from its own public copy as a git subtree, on
its own version tags:

- `bunx @zabaca/zbc add space [--env <env>] [--ref <ref>]` pulls it into
  `vendor/space/` at the newest version tag (`--ref main`: the newest commit),
  adds the folder to the root workspace, installs the modules its deploy uses
  (`cloudflare`, `cloudflare-access`, `queue`, `r2`, `d1`), and writes the files
  a new install starts from in `packages/infra/environments/<env>/` and
  `packages/infra/space/`, each only when absent. It needs a clean git tree, and
  leaves the workspace entry, the starting files and `.zbc-vendor.json` in the
  working tree to be read and committed.
- `bunx @zabaca/zbc update space [--ref <ref>]` pulls a newer copy over it.
  The project's own edits are kept (a conflict is git's, resolved as any merge
  is), and the command names the files under `vendor/space/` the copy does not
  ship and the files that differ from the commit pulled.
- What to fill in before the first apply is `vendor/space/docs/install.md`.
  The install's declaration, install file and secrets are the project's own and
  stay outside `vendor/space/`.

`walgit` is a git host whose source of truth is a write-ahead log in object
storage. It is pulled the same way, from its own repository on its own version
tags, into `packages/walgit/`:

- `bunx @zabaca/zbc add walgit` needs a clean git tree. It installs the modules
  its deploy uses (`cloudflare`, `r2`). It does not ask for secrets:
  `packages/walgit/docs/install.md` lists them.
- `bunx @zabaca/zbc update walgit` pulls a newer copy over it and keeps the
  project's edits. A `packages/walgit/` that an earlier CLI copied there is not
  touched: the command prints the steps that replace it with a pulled one and
  carry the edits over. It prints none while walgit's repository cannot be
  reached or, with no `--ref`, has no version tag.
