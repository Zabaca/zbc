# cloudflare-token — upgrade

**Consumers:** agent-lab, ceo, claude-mitm-proxy, leeandco, lofi, lov, radiolo, railmid  ·  **Declared in production by:** all eight (applied: agent-lab)

Module paths are under `packages/cli/templates/infra/modules/`; a bare
`index.ts` is cloudflare-token's. The module has not changed since the last
run, so nothing here closed.

## What they needed

A scoped Cloudflare token that works when its reader first uses it, covers only
the zone or bucket it is for, and lasts as long as its reader holds it. Main
mints from a per-instance root (index.ts:215), holds the outputs at the imports
edge until a probe passes (:332-351) and rolls the value on every apply
(:237-240). Five needs are left.

## The interface, from five implementations

leeandco's fork, agent-lab's `stored-token`, ceo's `r2-keys`, lov's
`secret-token`, and the built-in as lofi, radiolo, railmid and
claude-mitm-proxy declare it.

### `zones` with a root that only mints (lofi, radiolo, railmid)

`zones` takes names (index.ts:203-207) and resolves them with the root token
(:274-286), which then needs Zone Read. All three roots hold only the
token-minting scope, so all three leave `zones` unset, in near-identical
comments, and their zone-scoped grants cover every zone of the account
(:81-89). zbc's own `zabaca-dns-token.ts:18-23` does the same. Nobody built an
alternative: three sightings of the need, none of an interface.

### Readiness for an Access token (leeandco, radiolo)

`READ_PROBES` has six rows and none for Access (index.ts:142-149), so an
Access-only token is proven by `/tokens/verify` (:169-171), which leeandco
measured going green about 1.5 s before a scope-gated call. radiolo quotes that
figure: two consumers, one measurement. leeandco's fork lets the instance name
the path (`readinessProbe`, set on seven of its eight instances) and warns when
it falls back to verify. Main's table already yields the same path for five of
those and another scope-gated path for a sixth; only the Access token would
fall back, and it would do so silently: a first-attempt pass prints nothing
(`packages/cli/src/engine/readiness.ts:168-175`) and `proves` still claims read
permissions (index.ts:333). The first call cloudflare-access makes with such a
token reads the organisation (cloudflare-access/index.ts:1040); refused, with
no `orgName` declared, it warns and leaves `teamDomain` unchecked (:1113-1127).

### Duplicate permission-group names (leeandco)

"Access: Apps and Policies Read/Write" each exist twice, account- and
zone-scoped. Main grants every group carrying the name (index.ts:264-272) and
cannot be asked for one (:261-263). leeandco's fork lets `zones` choose the
twin and throws where that settles nothing, rejecting "grant both" because it
widens a token the caller narrowed. Neither fits every instance: qom's Access
token sets `zones` and needs the account twin, which leeandco's rule would
withhold; railmid calls granting both "not a problem".

### A credential that outlives the apply (agent-lab, ceo, claude-mitm-proxy)

Two independent modules, for a holder outside the apply:

| | agent-lab `stored-token` | ceo `r2-keys` |
|---|---|---|
| Credential | a token value or derived S3 keys | S3 keys for one bucket, read-write or read-only per key |
| Minted | by a `mint` action; apply only proves the stored value works | in apply, once |
| Rolled | by `rotate`, an `irreversible` action | by a `roll` config key naming the token |
| Written to | its own environment's `secrets.yaml`, named by an `env` key | `secretsFile`, possibly another environment's |
| Root absent | refuses, with the command to run | warns and converges nothing |

They agree that apply never rolls, that outputs are names and ids and never the
credential, that the root may come from `process.env` rather than this repo's
`secrets.yaml`, that the write is `sops set --value-stdin`, and on the S3
derivation main also uses (index.ts:103-111). Both grant per bucket, which
main's policy builder cannot (:66-97).

claude-mitm-proxy shows the need from the other side: it pushes the built-in's
`tokenValue` to a Worker as a runtime secret. That works only while the token
and the Worker apply together; applying the token instance alone rolls the
value and leaves the Worker holding a dead one. The write to `secrets.yaml` is
[engine-credential-lifecycle](./engine-credential-lifecycle.md)'s, as is one
credential shared across repos; S3 keys derived by hand are
[cli-gaps](./cli-gaps.md)'s.

### A token that is not minted (lov)

`secret-token` returns one `secrets.yaml` value as `tokenValue`, declared
`rotates: 'never'`, the only such declaration in any consumer. Of its two
reasons, cloudflare-access's reference-only credential was closed by #193
(`apiToken: { secret }`); a root that cannot create tokens (9109) is an account
constraint and stands (index.ts:242).

### Where each Cloudflare module takes its credential

| Source | Modules on main |
|---|---|
| `CLOUDFLARE_API_TOKEN` only | `r2` (:48, :90), `cloudflare-email` (:243, :453), `queue` (:218, :289) |
| `{ from, output }`, else that secret | `cloudflare` (:475), `d1` (:231) |
| `{ from, output }` only | `cloudflare-zone` (:219-224), `cloudflare-tunnel` (:111) |
| `{ from, output }` or `{ secret }` | `cloudflare-access` (:105-108, #193) |

ceo's own `cloudflare-tunnel` rewrite and `cloudflare-dns-record` take
`{ secret }`. Each module's gap is in its own case: [r2](./r2.md),
[cloudflare-email](./cloudflare-email.md),
[cloudflare-tunnel](./cloudflare-tunnel.md),
[cloudflare-zone](./cloudflare-zone.md).

## What it takes upstream

1. **`zones`.** A zone-id form beside names (index.ts:207) skips the root
   lookup (:276-283). Open: whether names should instead resolve with a
   credential other than the root.
2. **Readiness.**
   - `READ_PROBES` rows for the Access read groups, at the reads
     cloudflare-access makes (cloudflare-access/index.ts:1040, :1146, :1196,
     :1256).
   - Say when only verify ran. `proves` is one string per module
     (`packages/cli/templates/infra/src/types.ts:84`), so it must cover both
     cases or depend on config.
   - The docs say four hand-rolled loops could not tell a transient refusal
     from a permanent one (ADR-0013:9, :35; types.ts:48-49; readiness.ts:18-20).
     leeandco's retries only 10000, 401 and 403, and ceo's only a 404.
   - Open: an instance-level probe path (`ready` is declared on the module,
     `src/define-module.ts:22`); a probe for the S3 keys main emits unproven
     (index.ts:320); a wait usable by a script ([d1](./d1.md) carries the three
     that re-implement it); failing fast on a code no wait fixes, such as R2's
     10042, which main retries until the budget ends (readiness.ts:176-181).
3. **Twins.** A permission entry that names its scope (`permissions` is a list
   of strings, index.ts:201), with both as the default.
4. **A credential that outlives the apply**, as a mode here or a module beside
   it: apply proves and never rolls, minting and rolling are deliberate. No
   built-in declares `rotates: 'never'`, and `registry.json:12` says never to
   store a minted value. The engine half: a `secrets.yaml` writer a module can
   call with the value on stdin (main's is private to the CLI and passes it in
   argv, `packages/cli/src/commands/secret.ts:51-76`), and the environment's
   name on the context (types.ts:98-102;
   [engine-verbs](./engine-verbs.md)). Open: mint in an action or in apply;
   whether the store may be another environment's file.
5. **Bucket grants.** A `buckets` key building the bucket resource, and
   `permissions` allowed empty when it is set (index.ts:201).

## Evidence

Instance files are under `packages/infra/environments/production/`, modules
under `packages/infra/modules/`.

- **agent-lab** (`stored-token`, novel; subtree; applied: five stored keys in
  daily use): `stored-token/index.ts:13-25` (why), `:35-36` (bucket resource),
  `:47` (`buckets`), `:88-95` (S3 derivation), `:122-132` (wait), `:138-158`
  (stdin write), `:160-167` (root from `process.env`), `:195-208` (apply),
  `:209-247` (`mint`, `rotate`); `agent-lab-data-key.ts:6-20`,
  `agent-lab-r2-admin.ts:3-16`.
- **ceo** (`r2-keys`, novel; copy mode; 20 production instances):
  `r2-keys/index.ts:20-21`, `:28`, `:34-36`, `:55-70`, `:94`, `:112`, `:115`,
  `:120`, `:218`. `{ secret }`: `cloudflare-tunnel/index.ts:100`,
  `cloudflare-dns-record/index.ts:86`. Its retry: `gcp/index.ts:120-126`.
- **claude-mitm-proxy** (built-in, `stale` at 83740ac): `fleet.ts:38`;
  `vendor/zbc/modules/cloudflare-token/index.ts:16-21` (rolled every apply; no
  `secretOutputs` at that vintage).
- **leeandco** (`divergent`, nearestRev 3a5bf85, through foundry's copy; seven
  production instances and one preview): `cloudflare-token/index.ts:246-253`,
  `:267` (twins), `:388` (measurements), `:404`, `:425-437` (retry codes),
  `:439` (`waitUntilUsable`), `:552` (`readinessProbe`), `:562`, `:642-650`
  (fallback warning); `leeandco-access-token.ts:114`;
  `docs/research/cloudflare-credential-forensics.md:103-114` (10042).
- **lofi** (built-in, `current`): `lofi-deploy-token.ts:13-15`, `:22`.
- **lov** (`secret-token`, novel): `secret-token/index.ts:4-19`;
  `lov-access-token.ts:8-11`, read by `lov-access.ts:26` and
  `lov-access-oauth.ts:24`.
- **radiolo** (built-in, `current`): `admin-access-token.ts:30-35`, `:43-51`;
  `dns-token.ts:6-9`; `admin-deploy-token.ts:31-35`.
- **railmid** (built-in, `stale` at ec24ecb; three token instances):
  `railmid-redirect-token.ts:21-30`; `railmid-access-token.ts:22-31`.
- **qom** (not counted; the twin case): `qom-access-token.ts:30-39`.
- **foundry** (frozen at 2026-10-19, not re-read): the copy leeandco's fork
  came through; `packages/infra/environments/ryzen-9/access-token.ts:34-45`, an
  Access-only token on the combined `Organizations, Identity Providers, and
  Groups Read` group.
- **main** at a38b837, cloudflare-token unchanged since 40ef706. Also
  `packages/infra/environments/production/zabaca-dns-token.ts:18-23`. No module
  under `templates/` declares `rotates: 'never'`, and nothing on main contains
  `edge.r2.bucket`.
