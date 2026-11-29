# cloudflare-email — upgrade

**Consumers:** ceo, leeandco, lov, qom, railmid  ·  **Declared in production by:** leeandco, lov, qom (applied, by its own comment), railmid  ·  **Operator script instead:** ceo
**Independent lineages:** 2. qom's module is leeandco's file with the punctuation changed; railmid's edit shares no code with it. lov runs the built-in unmodified.

*main* is `packages/cli/templates/infra/modules/cloudflare-email/index.ts` at
a38b837, unchanged since the last run; nothing in the module closed.

## What they needed

**A credential other than `CLOUDFLARE_API_TOKEN`** (leeandco, qom). Each
deploys into a second Cloudflare account that holds one credential at rest, a
root that can only mint; the rest are minted per apply by `cloudflare-token`
and arrive through `imports`. The only token main's module reads is the
environment's deploy token, which there belongs to the other account. railmid
and lov, on one account, widen their deploy token instead: railmid added five
scopes by hand, and lov's instance says to mint a short-lived token by hand for
the one apply if the deploy token is refused.

**A zone given by something other than its id** (leeandco, qom, railmid, lov).
Every call but two is under `/zones/<id>/`, and nothing an instance file
carries yields the id. leeandco and qom reference their `cloudflare-zone`
instance's `zoneId`, which also orders email before the zone's next read.
railmid names the zone and lets the module resolve it. lov looked the id up
through the API and pasted it, with the account id.

**Mail on a sub-domain without touching the apex** (ceo). ceo onboards two
sub-domains with a script that "does not use the repo's email module …, whose
routing half turns Email Routing on for the whole zone", and gates each run on
a before-and-after read of the apex MX, SPF and DMARC.

## The interface, from 2 implementations

| | leeandco, qom | railmid | main |
|---|---|---|---|
| zone | `zoneId`, a literal or `{ from, output }` | exactly one of `zone` (a name) and the same `zoneId` | `zoneId`, a literal |
| token | `apiToken?: { from, output }`, else `CLOUDFLARE_API_TOKEN` | `CLOUDFLARE_API_TOKEN` | `CLOUDFLARE_API_TOKEN` |
| destroy | refuses a referenced `zoneId`; the token falls back to the secret, silently | resolves the zone as apply does | the literal and the secret |

**They agree** that a literal `zoneId` is the wrong input, and that zone and
token resolve once, before any request.

**They differ on the replacement.** The reference needs a zone instance in the
same environment; the name needs none and costs Zone Read. railmid accepts
both.

**Only leeandco and qom take `apiToken`**, one lineage, in the shape main's
`cloudflare` and `d1` take.

**The destroy row is not interface.** Both forks read `ctx.imports` directly,
on the belief that teardown is passed none. The engine applies imports on
demand, so a destroy that asked through `ctx.output` would get both the token
and the zone id, and neither the refusal nor the silent fallback is forced.

## What it takes upstream

1. **`apiToken: { from, output }`**, optional, resolved in apply and destroy:
   main reads `ctx.secret('CLOUDFLARE_API_TOKEN')` in both (:243, :453). The
   10000 hint (:39-45), `registry.json:9,12` and the plugin catalog row
   (`packages/cli/plugin/skills/zbc/modules.md:23`) all say the module reuses
   that secret, and the hint lists all five scopes whichever half failed.
   [cloudflare-token](./cloudflare-token.md) has the table of which module
   takes its credential from where.
2. **`zoneId` as a literal or a `{ from, output }` reference**: it is
   `z.string()` (:220), and the module's only reference today is the Worker
   name.
3. **Optionally `zone`, a name**, exactly one of the two. railmid's lookup
   takes `zones[0]`, with no exact-name match and no account check;
   [cloudflare-zone](./cloudflare-zone.md) carries the missing shared lookup.
   The space kit also takes pasted `zoneId`s, for `queue`
   (`packages/cli/templates/apps/space/kit/install-file.ts:46`).

**Until then, main drops `apiToken` silently.** The schema is a plain
`z.object` (:216), which strips unknown keys, so `apiToken` beside a literal
`zoneId` parses and runs on `CLOUDFLARE_API_TOKEN`: against the wrong account,
for leeandco or qom. A copy-mode `zbc update` re-lays main's module over both
forks by name ([distribution-drift](./distribution-drift.md)).

**Left open:**

- **Routing on a sub-domain.** With `enableRouting`, main enables Email Routing
  on the zone (:307-320) before it provisions the sub-domain's records
  (:323-327), which is the step ceo's script avoids. Whether that call changes
  an apex whose mail is hosted elsewhere is unverified.
- **Destroy.** The change lets a full `zbc destroy` reach a live sending domain
  through its imports. `retain: true` on the instance now prevents that (#193);
  the module's docs and registry do not mention it. lov guards its instance
  with a comment, and notes that `enableRouting: false` plus an apply changes
  nothing (:307); ordering and blast radius kept in comments are
  [engine-apply-scope](./engine-apply-scope.md)'s.
- **Apex SPF.** Main says sending onboarding adds an SPF record to merge by
  hand with one already there (:27-28). leeandco, qom, web and lov each record
  the sending SPF and bounce MX at `cf-bounce.<domain>`, not at the name
  itself; web's runbook says the caveat applies to an apex
  "onboarded the old way". cedarpad's instance still says to check and
  hand-merge. If the four are right, the caveat is wrong for sending.
- **`dnsStatus`.** Main emits it (:236); no consumer reads it, and lov's
  post-apply check is a list of `dig` commands in a comment.

Linked: a catch-all Worker or a sender domain that lives in another repo
([engine-apply-scope](./engine-apply-scope.md)); ceo's unmodified copy of an
older module, with three production instances
([distribution-drift](./distribution-drift.md)).

## Evidence

Instance files are under `packages/infra/environments/production/`.

- **ceo** (operator script; its `cloudflare-email` copy is `stale` at 74c795d):
  `packages/studio/scripts/live/mail-onboard.ts:7-9`, `:13-20`, `:23-25`.
- **leeandco** (`divergent`, nearestRev 74c795d; two production instances):
  `packages/infra/modules/cloudflare-email/index.ts:50`, `:288-307`, `:403`,
  `:412`, `:628-650`; `leeandcoconstruction-email.ts:61-65` (SPF), `:101-107`,
  `:125-130`; `leeandcoconstruction-inbound.ts:125-130`.
- **lov** (built-in, `current`): `lov-email.ts:24-29` (the `dig` check; SPF),
  `:36-37`, `:39-41`, `:48-50`.
- **qom** (`divergent`, nearestRev 74c795d; leeandco's file):
  `packages/infra/modules/cloudflare-email/index.ts:288-307`, `:403`, `:412`;
  `qualityom-email.ts:12-16` (the first apply; SPF), `:41-42`.
- **railmid** (`divergent`, nearestRev 9224fda; inside the subtree prefix):
  `vendor/zbc/modules/cloudflare-email/index.ts:288-304` (`zones[0]` at `:304`),
  `:334`, `:345`, `:359-367`; `railmid-email.ts:38-47` (five scopes by hand),
  `:64-67`.
- **Apex SPF, not counted:** web `web-email.ts:17-19`,
  `docs/runbooks/email-sending-zabaca.md:19-25`; cedarpad
  `canvas-email.ts:41-46`.
- **main** at a38b837: lines above; `d1/index.ts:210-216`, `:231` and
  `cloudflare/index.ts:475`, `:642-644` (the `apiToken` shape);
  `cloudflare-api/index.ts:257` (`resolveApiToken`), `:286` (`resolveRef`);
  `packages/cli/templates/infra/src/types.ts:295` and
  `packages/cli/src/engine/destroy.ts:59-68` (`retain`). zbc's own
  `packages/infra/environments/production/email.ts:15` pastes the id too.
