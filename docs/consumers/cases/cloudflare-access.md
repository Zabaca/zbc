# cloudflare-access: upgrade

**Consumers:** ceo, claude-mitm-proxy, employee-hr, leeandco, lov, qom, radiolo, railmid  ·  **Deployed in production by:** ceo, employee-hr, leeandco, lov, qom, railmid (applied); claude-mitm-proxy, radiolo declare it
**Independent implementations:** 3. leeandco's own module; ceo's Access inline in its `cloudflare` fork, which employee-hr ported; lov's patch module beside the built-in. The rest run the built-in.

*main* is `packages/cli/templates/infra/modules/cloudflare-access/index.ts` at
d450030.

## What they needed

Deciding in the repo who may reach a hostname, before it serves anything. Main
does that for one hostname per application, by email address and service token.
This run closed the service-token secret (last section). Still needed:

| Need | By |
|---|---|
| 1. One application over several hosts | leeandco, qom |
| 2. A service token apart from an application, with a length and an expiry | leeandco, employee-hr |
| 3. The Zero Trust organisation | leeandco, qom, radiolo, railmid, claude-mitm-proxy |
| 4. Managed OAuth for an MCP client | lov |
| 5. An email domain, public paths, an iframe | ceo |
| 6. Gate before deploy, `aud` handed over, in one instance | ceo, employee-hr |

## The interface, from 3 implementations

**1. Several hosts.** leeandco's `additionalDomains` lists further `host/path`s,
sent as Cloudflare's `destinations`, so the apex and `www` share one `aud`. It
is the stated reason its site cannot use the built-in. qom declares a second
application and has its Worker accept a second audience, with a test holding the
two equal. On main `domain` is one string (:198), the body sends it alone
(:883-908), and a host added in the dashboard goes at the next PUT
(:1444-1452).

**2. Service tokens on their own.** leeandco has a standalone module with
`duration` and an `expiresAt` output, for a token no single application owns.
employee-hr writes the expiry date in a comment, because nothing reports it. On
main a token is minted for one application's instance and always lasts a year
(:1672). Nothing warns before a token expires. In ceo and employee-hr an
empty `serviceTokens` list removes the token policy alone; main's `allowDelete`
removes every undeclared policy or none (:1586-1607).

**3. The organisation.** Main compares `teamDomain`, renames to `orgName` and
adds one-time PIN. It never creates the organisation, by its own words "a
console step" (:1423-1436); leeandco, radiolo and railmid each did it by hand.
The fields belong to the whole account and not to an application (:42-49), but
nothing says which instance should declare them: qom puts them on both of its
instances. claude-mitm-proxy withholds the organisation scopes on purpose, so
its `teamDomain` is never compared. leeandco also uses the `cloudflare` login
provider, which main's list does not allow (:189).

**4. Managed OAuth.** lov's `access-managed-oauth` sends the application again
with `oauth_configuration` set, after every apply, because main's PUT has no
such field. Keys: on or off, dynamic client registration, session length (336 h)
and access-token lifetime (15 min). Managed OAuth is off for seconds at each
deploy, and applying the application alone by name leaves it off; the sign-in
wall itself stays up. That a PUT without the field clears it is lov's claim,
untested.

**5. New policy shapes.** ceo's `allowedEmailDomains`, `publicPaths` (for
example only the front page open) and `allowIframe` were written for one
hostname on 2026-12-15 and that hostname was removed the next day. One consumer,
nothing applied now. Main's `bypass` opens a path and everything under it
(:360-365), so it cannot say "only the front page", and a rule on an email
domain reads as foreign and is rewritten.

**6. One instance.** In ceo's lineage `access` is a key on the Worker's own
instance: applied before the deploy, its audience handed to the Worker. ceo
uses that on 9 `cloudflare` instances and the built-in on 8. Main reaches the
same order with a second instance, `imports` and `workerVars`. What is
missing is mostly the documentation.

## What it takes upstream

1. **`additionalDomains`**, sent as `destinations`. `findApp` matches on
   `domain`, then name (:993-1001), and the only domain output is `appDomain`
   (:1210).
2. **A token module, or a `duration` key and an expiry output** beside
   `serviceTokenName` (:243). Open: who warns, and when.
3. **The organisation.** One paragraph on which instance declares its fields,
   and `cloudflare` in `identityProviders`. Unchecked: whether the API can
   create an organisation, and leeandco's claim that the provider needs no
   configuration.
4. **`oauthConfiguration`** in `appBody`. lov names this as the exit for its
   module.
5. **Wiring.** `plugin/skills/zbc/wiring.md:146-150` names this module only as
   an `apiToken` example. The worked example is in the key broker's README
   (`packages/cli/templates/apps/key-broker/README.md:100-112`). Nothing flags a
   routed Worker with no Access instance.

Retiring an application (employee-hr's `retireAccessDomains`, ceo's
`removeOnDestroy`; main has no `destroy`, on purpose, :106-107) is
[engine-undeclared-state](./engine-undeclared-state.md)'s. Whether the token
that applies this module works yet is [cloudflare-token](./cloudflare-token.md)'s.

## Closed since the last run

- **The shown-once service-token secret.** Minted and rotated by an action,
  stored in `secrets.yaml`, never printed or an output: #239, #240. Taken by
  radiolo (which dropped a script that scraped the apply log), railmid and
  leeandco's `space` environment. Not taken by leeandco's own module,
  employee-hr or lov.
- **A missing token name is refused, not minted:** #240 (:1480-1491). ceo's and
  employee-hr's rule. The secret's key names are set per instance in the same
  change.
- **A token whose secret lives elsewhere** (`serviceTokenHeldElsewhere`): #243,
  taken by web.
- **The secret stored in another environment** (`{ environment, key }`): #244,
  taken by ceo.
- **The client id stored beside it** (`serviceTokenClientId`): #249. radiolo
  and railmid have the file and still copy the id by hand.
- ceo dropped its own copy of this module for the built-in.

## Evidence

Instance files are under `packages/infra/environments/production/`, modules
under `packages/infra/modules/`.

- **ceo** (`cloudflare`, `divergent`; applied): `cloudflare/index.ts:645`
  (`domain`), `:653` (`allowedEmailDomains`), `:661` (`allowIframe`), `:671`
  (`removeOnDestroy`), `:692` (`bypassPaths`), `:701-703` (`publicPaths`),
  `:736` (`serviceTokens`, admitted by name, never minted), `:1006` (destroy).
- **claude-mitm-proxy** (built-in; declared): `fleet-access.ts:17-27`,
  `fleet-access-token.ts:10-15` (the scopes withheld).
- **employee-hr** (`cloudflare`, `divergent`, ported from ceo's; applied):
  `cloudflare/index.ts:653-669`, `:696`, `:724`, `:867`;
  `cloudflare/d1-access.ts:69-83`, `:94-152` (`:135` unknown name, `:148` the
  policy deleted), `:155-159`, `:171-191` (retiring); the expiry comment in its
  app instance at `:51-58`, `:88`.
- **leeandco** (`divergent`, nearestRev 7600753, similarity 0.331; applied):
  `cloudflare-access/index.ts:184`, `:199-211`, `:534-570`, `:864`;
  `leeandco-access.ts:134-145` (the provider), `:151` (`additionalDomains`);
  `cloudflare-access-service-token/index.ts:126`, `:136`, `:151`, `:174-180`
  (no update, no roll), `:226`, `:283-292` (novel);
  `leeandco-cli-service-token.ts:63-98`.
- **lov** (built-in plus `access-managed-oauth`, novel; applied):
  `access-managed-oauth/index.ts:10-16`, `:20-61`; `lov-access-oauth.ts:17-25`.
- **qom** (built-in; applied): `qom-access-apex.ts:23-27`, `:34-37`, `:48-52`;
  `qom.ts:81` (the second audience).
- **radiolo** (built-in; declared): `admin-access.ts:62-67` (the client id by
  hand), `:74-81` (the organisation by hand).
- **railmid** (built-in; applied): `docs/runbooks/admin-tokens.md:35-48` (the
  organisation by hand), `:80-84` (the client id).
- **Built-in with no gap, not counted:** cedarpad, games, web.
- **main** at d450030: lines above, and `:51-57` (`auth_domain` compared),
  `:134-137` (`apiToken`), `:208-211` (`emails`), `:250-261`
  (`serviceTokenSecret`), `:268`, `:275`, `:346` (`allowDelete`), `:1345-1359`
  (an unreadable organisation is a warning unless `orgName` is declared),
  `:1653-1709` (`mint`, `rotate`). A targeted apply takes the target and its
  imports only (`packages/cli/src/engine/resolve.ts:39-53`). Nothing under
  `packages/cli/templates/infra/` matches `destinations`, `additionalDomains`,
  `oauth_configuration` or `allow_iframe`.
