# cloudflare-email: upgrade

**Consumers:** cedarpad, ceo, leeandco, lov, qom, web  ·  **Deployed in production by:** cedarpad, leeandco, lov, qom, web (applied; lov's routing half is not); ceo by an operator script for the need below, and by three built-in instances
**Independent implementations:** 2. leeandco's fork, whose file qom carries with the punctuation changed; ceo's script. The rest run the built-in.

*main* is `packages/cli/templates/infra/modules/cloudflare-email/index.ts` at
d450030.

## What they needed

The last run's needs, another credential and a zone named or referenced in
place of its id, are both closed (last section). What is left is about reach:
the module works on a whole zone where a consumer means one name in it.

| Need | By | Today on main |
|---|---|---|
| Mail on a sub-domain without touching the apex | ceo | routing is enabled on the zone first (:387-392), then the sub-domain's records are added (:398-411) |
| Turning routing off and keeping sending | lov | `enableRouting: false` does nothing (:379); destroy takes both (:572-600) |
| SPF advice that matches what sending does | cedarpad, against leeandco, lov, qom, web | "merge by hand" (:35-36) |

## The interface, from 2 implementations

**A sub-domain beside a live apex.** ceo onboards sub-domains with a script,
because the module's "routing half turns Email Routing on for the whole zone".
The script reads the apex's MX, SPF and DMARC before and after and compares
them, adds the sub-domain's four receiving records after one dashboard step, and
writes one rule per address. web, whose apex mail is also hosted elsewhere,
keeps routing off in its instance for the same reason. Whether enabling routing on a zone
changes such an apex when the declared domain is a sub-domain is unverified; if
it does not, this need is one sentence of documentation.

**Off.** lov writes in a comment that setting `enableRouting: false` and
applying changes nothing, and that destroy is no way out because it deletes the
sending half too. An instance with `retain: true` has no way at all. Read on
main, and met by nobody yet: destroy also deletes every rule carrying the
module's name prefix, whichever domain it is for (:541-546), and disables
routing for the whole zone, so an instance for a sub-domain would take the
apex's routing with it.

**SPF.** Main says sending adds an SPF record to merge by hand with one already
there. leeandco, qom, web, lov and an instance of ceo's each record the sending
SPF and bounce MX at `cf-bounce.<domain>`; web, with routing off, checked that
sending wrote nothing at the apex. cedarpad's instance still tells its reader to
merge. If the five are right, the advice is wrong for sending.

## What it takes upstream

1. **Establish what zone-wide enable does** to an apex with foreign MX, and say
   it in the module. If it is harmful, a sub-domain form that writes only its
   own records.
2. **An off that an apply performs**, or a refusal when routing is live and the
   instance says `false`.
3. **Destroy scoped to the declared domain's rules**, with routing disabled only
   when no other rule is left.
4. **The SPF caveat** in the header and `registry.json:12`, checked and
   corrected.
5. Small: the 10000 hint lists all five scopes whichever half failed (:45-53);
   nobody reads the `dnsStatus` output (:306); nothing in the module's docs
   mentions `retain` as the guard on a live sending domain.

The zone lookup takes the first match, with no exact-name or account check
(:240-247); that is [cloudflare-zone](./cloudflare-zone.md)'s. Rules left behind
when an address is dropped are
[engine-undeclared-state](./engine-undeclared-state.md)'s.

## Closed since the last run

- **`apiToken`**, `{ from, output }` or `{ secret }`, in apply and destroy, and
  **`zoneId` as a reference**: #236. leeandco and qom, whose forks exist for
  this, have not taken it. Every key of qom's copy is now on main in the same
  shape. In both forks destroy still refuses a referenced `zoneId`, and
  leeandco's has no fallback secret left, so it throws.
- **`zone`, a name**: #247, lifted from railmid's fork. Taken by railmid (its
  edit is gone) and splown. cedarpad, foothill-metabolic, lov, web, all three of
  ceo's instances and zbc's own still paste an id.
- **An unknown key such as `apiToken` dropped in silence**: #318.
- **An update that writes over a fork**: #235 keeps and names it.
- **Destroy of a live sending domain by a full `zbc destroy`**: guarded by
  `retain`, #193.

## Evidence

Instance files are under `packages/infra/environments/production/`.

- **ceo** (operator script; three built-in instances):
  `packages/studio/scripts/live/mail-onboard.ts:7-9` (why), `:13-22` (the steps
  and the gate).
- **web** (built-in; applied): `web-email.ts:12-15` (routing kept off),
  `:17-19` (SPF).
- **lov** (built-in; sending applied): `lov-email.ts:24-29` (SPF), `:36-37`
  (off does nothing, destroy takes sending), `:49-50` (the pasted id).
- **cedarpad** (built-in; applied): `canvas-email.ts:41-46` (told to merge).
- **leeandco** (`divergent`, nearestRev 74c795d, similarity 0.653; two
  instances; applied): `packages/infra/modules/cloudflare-email/index.ts:403`,
  `:412`, `:627-650` (destroy); `leeandcoconstruction-email.ts:59-65` (SPF),
  `:129`, `:137`; `leeandcoconstruction-inbound.ts:129-135`.
- **qom** (`divergent`, nearestRev 74c795d, similarity 0.597; applied):
  `packages/infra/modules/cloudflare-email/index.ts:403`, `:412`, `:640-650`;
  `qualityom-email.ts:12-16` (SPF), `:41-42`.
- **Closed or no gap, not counted:** railmid (`railmid-email.ts:38-47`, `:64`),
  splown (`splown-email.ts:19`), foothill-metabolic (one instance).
- **main** at d450030: lines above, and `:230-255` (`zoneIdFor`), `:264`
  (`apiToken`), `:270` (`zoneId`), `:278` (`zone`), `:290-300` (exactly one),
  `:524-600` (destroy). zbc's own
  `packages/infra/environments/production/email.ts:14-17` pastes the id. The
  space kit pastes one too, for `queue`
  (`packages/cli/templates/apps/space/kit/install-file.ts:62`, `:198`).
