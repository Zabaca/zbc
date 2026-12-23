# cloudflare-token: upgrade

**Consumers:** agent-lab, ceo, claude-mitm-proxy, croft, games, leeandco, lofi, lov, qom, radiolo, railmid  ·  **Deployed in production by:** agent-lab, ceo, leeandco, lofi, lov, qom, railmid (applied); claude-mitm-proxy, croft, games, radiolo declare it

Module paths are under `packages/cli/templates/infra/modules/`; a bare
`index.ts` is cloudflare-token's.

## What they needed

A scoped Cloudflare token that works when its reader first uses it, covers only
the zone or bucket it is for, and lasts as long as its reader holds it.

Main now has two modules for that. `cloudflare-token` mints from a root and
rolls the value on every apply (index.ts:340). `cloudflare-stored-token` mints
once by an action, stores the value, and on apply only proves it still works.
The second closed the largest need of the last run. What is left is mostly
**proof that a token works** and **narrowing**.

## The interface, from 4 implementations

leeandco's fork, agent-lab's `stored-token`, ceo's `r2-keys` and lov's
`secret-token`. The other consumers run the built-in.

### Still needed

| Need | By | Today on main |
|---|---|---|
| Readiness that means something for an Access token | leeandco, qom, radiolo | no Access row in `READ_PROBES` (index.ts:142-149), so it falls back to `/tokens/verify` (:169-171) without saying so |
| A probe the instance names | leeandco | `ready` belongs to the module (`src/types.ts:289`) |
| One of two same-named permission groups | leeandco | both are granted (index.ts:271-286) |
| Bucket grants on a token minted per apply | nobody yet; leeandco grants account-wide | only `cloudflare-stored-token` has `buckets` |
| One instance holding several bucket keys, read-only or read-write each, revoked on destroy | ceo | one credential per instance, no `destroy` |
| A home for a deploy token minted outside any instance | cedarpad, crux, leeandco, railmid | `cloudflare-stored-token` fits; nobody uses it |

**Readiness.** leeandco measured verify going green in 0.1 s while a
scope-gated call took 0.6 to 1.6 s. It names a probe path (`readinessProbe`) on
seven of its eight instances and warns when it falls back. qom and radiolo run
the built-in, quote that figure, and write in the instance that a first apply
may fail on code 10000 and be run again. Three sightings, one measurement. On
main a first-attempt pass prints nothing (`src/engine/readiness.ts:168-175`),
and the module still claims the token "can exercise the read permissions it was
granted" (index.ts:362). The first reader, cloudflare-access, then reads the
organisation (cloudflare-access/index.ts:1272) and on a refusal only warns,
leaving `teamDomain` unchecked (:1352-1358).

**Same-named groups.** "Access: Apps and Policies" exists once for the account
and once for the zone. leeandco's fork lets `zones` choose and throws on a tie.
qom sets `zones` and needs the account one, which leeandco's rule would
withhold and main's grant of both serves; railmid calls both "not a problem".

## What it takes upstream

1. **Readiness.** `READ_PROBES` rows for the Access read groups, and a line in
   the log when only verify ran. Open: an instance-level path; a probe for the
   S3 keys cloudflare-token emits unproven (index.ts:349);
   `cloudflare-stored-token` proves a stored token value by verify alone
   (cloudflare-stored-token/index.ts:177-188), so an Access token there has the
   same hole; failing at once on a code no wait fixes, such as R2's 10042,
   which main retries to the deadline (`src/engine/readiness.ts:165-192`).
2. **Groups.** A permission entry that names its scope, with both as the
   default. `cloudflare-stored-token` repeats the rule (:113-121).
3. **`buckets` on cloudflare-token**, building the resource
   `cloudflare-stored-token` already builds (:48-49), with `permissions`
   allowed empty beside it (index.ts:201).
4. **`cloudflare-stored-token`, against the two modules it came from.** It has
   no `destroy`, so removing an instance leaves the token alive; ceo's revokes
   by exact name. Storing into another environment's file is
   [engine-credential-lifecycle](./engine-credential-lifecycle.md)'s.
5. **Wording.** Three hints ask for "Edit", where a minted token needs the
   Read and Write groups by name: `r2/index.ts:33`, `r2/registry.json:8`,
   `d1/index.ts:45`. zbc's own `zabaca-dns-token` still leaves `zones` unset
   for a reason #238 removed.

The zone lookup itself, which takes the first match, is
[cloudflare-zone](./cloudflare-zone.md)'s.

## Closed since the last run

- **`zones` without a root that can read zones:** `{ id }` and
  `{ from, output }` beside a name, #238. Not taken: lofi, railmid, radiolo and
  claude-mitm-proxy still leave `zones` unset with that reason in a comment, so
  their zone grants cover the whole account. (A token its own zone instance
  imports must use `{ id }`; the reference would be a cycle.)
- **A credential that outlives the apply, and bucket grants:**
  `cloudflare-stored-token`, #242, from agent-lab's and ceo's modules. No
  consumer has an instance yet; ceo, cedarpad, leeandco and railmid have the
  file.
- **A `secrets.yaml` write with the value on stdin:** #239.
- **`apiToken` as `{ from, output }` or `{ secret }`** on `r2`,
  `cloudflare-email`, `queue`, `d1` and `cloudflare-tunnel`: #236. That answers
  the old r2 case: a module minting its own bucket's keys no longer needs the
  environment's one fixed deploy token. A token narrowed to one bucket works
  with `r2` only if it can also list buckets (r2/index.ts:117-141).
- **A token that is not minted** (lov's `secret-token`): cloudflare-access took
  `{ secret }` in #193, and a repo whose root cannot mint can use the key
  broker, #298.
- **`rotates: 'never'`** is now declared by a built-in, `cloudflare-tunnel`,
  #241.

## Evidence

Instance files are under `packages/infra/environments/production/`, modules
under `packages/infra/modules/`.

- **agent-lab** (`stored-token`, novel; applied): `stored-token/index.ts:10-33`
  (why), `:38-59` (config, `buckets` at `:47`), `:138-158` (stdin write),
  `:209-247` (`mint`, `rotate`); `agent-lab-r2-admin.ts:3-6,13-14`,
  `agent-lab-data-key.ts:13-18`.
- **ceo** (`r2-keys`, novel; 19 instances; applied): `r2-keys/index.ts:20-24`
  (one token per key, access levels), `:26-32` (sops on stdin, no outputs),
  `:34-46` (never rolls in apply), `:55-74` (the root), `:85-92`, `:408-441`
  (destroy revokes).
- **leeandco** (`divergent`, nearestRev 3a5bf85, similarity 0.294; eight
  instances; applied): `cloudflare-token/index.ts:242-266` (the group rule),
  `:384-402` (the measurements), `:425-439` (retry codes), `:552`
  (`readinessProbe`), `:562`, `:642-650` (the fallback warning);
  `leeandco-access-token.ts:114`;
  `docs/research/cloudflare-credential-forensics.md:103-114` (10042).
- **qom** (built-in, five instances; applied): `qom-access-token.ts:30-39`
  (groups), `:41-48` (readiness).
- **radiolo** (built-in, four instances; declared):
  `admin-access-token.ts:30-35`, `admin-deploy-token.ts:31-35`,
  `dns-token.ts:6-9`.
- **railmid** (built-in, three instances; applied):
  `railmid-redirect-token.ts:21-30`, `railmid-access-token.ts:22-31`.
- **claude-mitm-proxy** (built-in, three instances; declared):
  `fleet-deploy-token.ts:7-9`.
- **lofi** (built-in; applied, inferred from its live site):
  `lofi-deploy-token.ts:13-16,22`. It cites zbc's own instance, so it is not an
  independent sighting.
- **croft** (declared): `croft-deploy-token.ts:7-14`. **games** (declared):
  `games-deploy-token.ts:10-17`. Both leave `zones` unset and give no reason.
- **lov** (`secret-token`, novel; applied): `secret-token/index.ts:4-19`,
  `lov-access-token.ts:4-11`.
- **Built-in with no gap, not counted:** cedarpad and web, one instance each.
- **foundry** (frozen at 2026-10-19, not re-read): the copy leeandco's fork came
  through; `packages/infra/environments/ryzen-9/access-token.ts:34-45`, an
  Access-only token.
- **main** at d450030: `index.ts:213-221` (`zones`), `:229` (`rootTokenSecret`),
  `:251-254` (`secretOutputs`), `:290-315` (zone resolution);
  `cloudflare-stored-token/index.ts:13-39` (what it is), `:51-91` (config),
  `:190-195` (S3 keys proven by listing the bucket), `:262` (the store),
  `:282-294` (apply proves), `:296`, `:320-323` (`mint`, `rotate`);
  `cloudflare-api/index.ts:310-327` (the `apiToken` forms). `src/types.ts` is
  under `packages/cli/templates/infra/`, `src/engine/` under `packages/cli/`.
