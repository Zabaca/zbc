# cloudflare-access — upgrade

**Consumers:** ceo, claude-mitm-proxy, employee-hr, leeandco, lov, qom  ·  **Declared in production by:** all six
**Independent implementations:** 3. leeandco's own module; ceo's Access inline in its `cloudflare` fork, which employee-hr ported; lov's patch module beside the built-in. qom and claude-mitm-proxy run the built-in.

*main* is `packages/cli/templates/infra/modules/cloudflare-access/index.ts` at
a38b837.

## What they needed

Deciding in the repo who may reach a hostname, before it serves anything.
Main's module does that for one hostname per application, and since the last
run two gaps closed:

- closed by #193: a path Access steps aside for, as `bypass: true` on a
  path-scoped application (main :303, :329), which ceo's `bypassPaths` asked
  for;
- closed by #193: the credential from `secrets.yaml`, as
  `apiToken: { secret }` (main :105-108), which was ceo's and employee-hr's
  reason for not importing a minted token and one of lov's two reasons for its
  `secret-token` shim ([cloudflare-token](./cloudflare-token.md)).

Six needs are left.

## The interface, from 3 implementations

leeandco's module agrees with main on `teamDomain` compared and echoed,
`orgName`, the `identityProviders` enum, `serviceTokens` as references,
`allowDelete` defaulting to false with undeclared policies reported, and no
`destroy`. It is not a copy (similarity 0.331); which was written first is not
established.

### 1. One application over several hosts (leeandco, qom)

leeandco's `additionalDomains` lists further `host/path`s, sent with `domain`
as Cloudflare's `destinations`, so the apex and `www` share one `aud`. It is
the stated reason its site cannot use the vendored module, which its `space`
environment does use, at four applications and four `aud`s. qom, not allowed to
edit its vendored copy, declares a second application for its apex and has its
Worker accept a second audience; a hostname added in the dashboard would be
wiped by the next apply's PUT.

### 2. Service tokens (ceo, employee-hr, leeandco)

Three positions, two lineages and main:

| | Mints | A name not found | Secret | Duration |
|---|---|---|---|---|
| main, inline `serviceTokenName` | yes, in the application's apply | minted | printed and emitted as `clientSecret` | fixed, one year |
| leeandco, a standalone module | once, apart from any application | minted | printed once under configurable key names, never an output | `duration` key; `expiresAt` output |
| ceo, employee-hr `serviceTokens` | never; tokens are minted by hand | hard error | not handled | written in a comment |

ceo and employee-hr also treat an empty list as "delete the token policy",
leaving every other policy alone. Capturing the shown-once secret is
[engine-credential-lifecycle](./engine-credential-lifecycle.md)'s.

### 3. The Zero Trust organisation (claude-mitm-proxy, leeandco, qom)

Main reads the organisation, refuses a `teamDomain` mismatch and renames to
`orgName`; it never creates one. radiolo, railmid and leeandco each created
theirs by hand, outside any apply. claude-mitm-proxy withholds the organisation scopes
from its token, so the module warns and skips the comparison, and one-time PIN
is enabled by hand. qom declares the organisation fields on both its instances
and pins them equal with a test, since every instance may carry them. leeandco
relies on the `cloudflare` login provider beside one-time PIN and cannot
declare it.

### 4. Managed OAuth for an MCP client (lov)

lov's `access-managed-oauth` re-PUTs the application with
`oauth_configuration` set after every `lov-access` apply, because the built-in
PUTs a fixed body with no such field. Its comment names the exit: "add
oauthConfiguration to zbc's cloudflare-access appBody, then delete this
module." That the provider clears an omitted field is asserted, by lov and by
main's own comment, not tested. Nothing imports the patch instance, so the two
targeted applies lov's instance files give leave Managed OAuth off until it is
applied by name.

### 5. Retiring an application (employee-hr)

`retireAccessDomains` deletes the Access application on a hostname that moved
from gated to public, after the deploy and the secrets so a failed apply
leaves the old gate up, and keeps deleting one recreated by hand. A guard
refuses to retire the hostname `access` protects.

### 6. One instance: gate before the deploy, `aud` handed over (ceo, employee-hr)

In this lineage `access` is one key on the Worker's instance: applied before
`wrangler deploy`, its audience deployed as `CF_ACCESS_AUD`. ceo uses the
inline form on 9 of 28 `cloudflare` instances and the built-in module on 7.
Main reaches the same order by composition: a second instance, `imports`, and a
`workerVars` reference to `aud`.

## What it takes upstream

1. **`additionalDomains`.** `domain` is one string (main :169), the body sends
   it alone (:772), `findApp` matches on `domain` then name (:870-877) and the
   only domain output is `appDomain` (:988).
2. **Service tokens.** No built-in mints a token apart from an application
   (`serviceTokenName`, :212). Duration is fixed at `'8760h'` (:1261), the
   printed key names are fixed (:962-965), a missing name is minted
   (:1257-1266), and no output carries the expiry. `clientSecret` is an output
   (:1002) with no `secretOutputs` declaration. `allowDelete` removes every
   undeclared policy or none (:1382-1391), so the token policy cannot be
   revoked alone. Open: a standalone module on leeandco's shape, or the same
   keys inline; a refusal in place of a mint.
3. **The organisation.** Main GETs and PUTs `/access/organizations` (:1040,
   :1087) and never creates one; whether the API can is unchecked. The header
   says the three fields belong to the whole organisation (:41-48) but nothing
   says which instance should declare them. `identityProviders` accepts only
   `onetimepin` (:160); that `cloudflare` needs no configuration either is
   leeandco's claim, unchecked.
4. **`oauthConfiguration`**, sent as `oauth_configuration`: `appBody` has no
   such field (:760-785) and an existing application is always PUT (:1213-1220).
5. **An application that must be absent.** The module has no `destroy`, and its
   only `DELETE` is of a policy (:1383). Ordering a deletion after a
   dependent's apply, and removing what is no longer declared, are
   [engine-undeclared-state](./engine-undeclared-state.md)'s.
6. **Wiring.** `packages/cli/plugin/skills/zbc/wiring.md:109-111` names
   `cloudflare-access` only as an `apiToken` example; importing the Access
   instance and passing `teamDomain` and `aud` through `workerVars` is
   undocumented, and nothing flags a routed Worker that imports no Access
   instance. Since #193 a malformed `aud` is refused (`assertAudience`, :901)
   and an empty one is warned.

## Evidence

Instance files are under `packages/infra/environments/production/`, modules
under `packages/infra/modules/`.

- **ceo** (`cloudflare`, `divergent`, nearestRev 86441be, a base with no Access
  code; copy mode): `cloudflare/index.ts:428` (`accessOrganization`), `:436`
  (`access`), `:461-465` (`bypassPaths`), `:484-497` (`serviceTokens`, the
  empty-list deletion), `:607` (writes `auth_domain`), `:683` (unknown
  name refused), `:695-697`; `packages/infra/src/space-modules.ts:13`. The
  survey's `divergent` for its `cloudflare-access` copy (0.946 against cafe267)
  is punctuation, not a finding.
- **claude-mitm-proxy** (built-in, `stale` at 736f8d4): `fleet-access.ts:17-27`.
- **employee-hr** (`cloudflare`, `divergent`, nearestRev 3f30e5f; copy mode):
  `cloudflare/index.ts:653-669`, `:696`, `:724`, `:789`, `:867`;
  `cloudflare/d1-access.ts:75-83`, `:94-152` (`:135` unknown name, `:148`
  policy deleted), `:155-159`, `:171-191`; its app instance at `:20-24`,
  `:84-94`.
- **leeandco** (`divergent`, nearestRev 7600753, similarity 0.331):
  `cloudflare-access/index.ts:7-9`, `:184`, `:199-211`, `:247`, `:534-570`;
  `leeandco-access.ts:86-91`, `:134-137`, `:151`, `:208`; the four
  `packages/infra/environments/space/space-*-access.ts` on the vendored module;
  `cloudflare-access-service-token/index.ts:31-36`, `:126`, `:136`, `:151`,
  `:181`, `:226` (novel), declared at `leeandco-cli-service-token.ts:63-83`.
- **lov** (built-in, `stale` at 736f8d4, plus `access-managed-oauth`, novel):
  `access-managed-oauth/index.ts:10-16`, `:40-58`; `lov-access-oauth.ts:17-33`;
  targeted applies at `lov.ts:13`, `:29` and `lov-access.ts:20`.
- **qom** (built-in, `stale` at 736f8d4): `qom-access-apex.ts:23-27`, `:34-37`,
  `:48-52`.
- **The organisation by hand** (not counted): radiolo `admin-access.ts:74-78`;
  railmid `docs/runbooks/admin-tokens.md:35-39`.
- **main** at a38b837: lines above, and `:204` (`serviceTokens` as references),
  `:218` (`rotate`), `:234-235` ("A PUT is a full replace"), `:1113-1127` (an
  unreadable organisation is a warning unless `orgName` is declared). A
  targeted apply takes the target and its imports only
  (`packages/cli/src/engine/resolve.ts:38-51`). Nothing in the module
  matches `destinations`, `additionalDomains` or `oauth_configuration`.
