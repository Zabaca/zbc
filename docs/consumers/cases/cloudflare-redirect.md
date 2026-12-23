# cloudflare-redirect: new

**Consumers:** qom, railmid (2, independent)  ·  **Declared in production by:** both  ·  **Applied:** both, by whole-environment applies recorded on 2026-12-07
**The same need, written as Worker code:** web, cedarpad (and varnick, frozen at 2026-10-19). Read for this case, not counted.

## What they needed

A zone's Single Redirects, the entrypoint ruleset of the `http_request_dynamic_redirect` phase, declared in an instance file instead of the dashboard. Both instances are the canonical-host redirect: qom sends the apex to `www` with a 301; railmid sends `www` to the apex, still with the 302 its file calls a first step. Both chose a zone rule because the edge runs it before any code and before static assets, which would otherwise answer railmid's `www` ahead of its Worker.

Nothing on main touches rulesets, and nothing did at the last run.

The Worker-code versions show the cost of not having it. web wrote its redirect in code because zbc "can neither see nor reproduce dashboard state", and so runs the Worker before every static asset. cedarpad's is Astro middleware, which never fires for a prerendered page, so its homepage is server-rendered.

## The interface, from two implementations

**Agreed:** one phase of one zone; `accountId`; `zone` by name, refusing a zone in another account; `rules[]` with `description`, `expression`, a target, `statusCode` of 301, 302, 307 or 308, and `preserveQueryString`; no `destroy`, on purpose; a 10000 reported as the missing scope; built on `cloudflare-api`; its own minted token, not a wider deploy token.

**Disagreed:**

| | qom `cloudflare-redirect-rules` | railmid `cloudflare-redirect` |
|---|---|---|
| Undeclared live rules | reported; deleted only with `allowDelete`, default false | removed by the next apply |
| Writes | per rule, then a read-back | one PUT of the whole set; `rules: []` clears it |
| Rule identity | `ref`, required and unique | none: the body is the set |
| Order | not converged; new rules append | as declared |
| Target | `{ value }` or `{ expression }` | an expression |
| `preserveQueryString` | required | default false; a query carried twice or dropped is refused |
| `enabled` | always true | a field, default true |
| `apiToken` | required `{ from, output }` | optional, else `CLOUDFLARE_API_TOKEN` |

The first row decides the next three. qom rejects the whole-set PUT because each apply would re-send rules the repo does not own, rebuilt from a GET. railmid wants exactly that authority, so a dashboard-only rule cannot outlive an apply.

## What it takes upstream

A module under `packages/cli/templates/infra/modules/`: `index.ts` converging one zone's entrypoint, `registry.json` with `modules: ["cloudflare-api"]`, and the catalog row `packages/cli/src/plugin.test.ts:100-102` requires. The parts exist: the zone lookup and account refusal (`cloudflare-zone/index.ts:768-777`), `cf()` with per-code hints (`cloudflare-api/index.ts:135-152`), `createTestContext` (`packages/cli/templates/infra/src/testing.ts:62`).

**Decisions left, each constraining the next:**

1. **Undeclared rules: removed or reported.** Main does both. `cloudflare-zone` and `cloudflare-access` report and delete on opt-in (`cloudflare-zone/index.ts:237`, `cloudflare-access/index.ts:346`), and `pruneCustomDomains` is off by default (`cloudflare/index.ts:1240`); `r2`'s new `lifecycle` replaces the whole set and says so (`r2/index.ts:83-88`). Reporting needs a stable identity per rule, such as qom's `ref`.
2. **Order.** Free with a PUT. With per-rule writes it takes the `position` field qom names and leaves out; it matters only when two rules match one request.
3. **`apiToken` required or optional.** The shape is settled: `apiTokenSchema` and `apiTokenFor` (#236, `cloudflare-api/index.ts:309-327`).
4. **Smaller:** `enabled`, the target's shape, and the outputs, which share only `rulesetId`. Nothing imports either instance.

railmid's query check knows only `http.request.uri` and `.uri.path`; a static `{ value }` target would pass it unchecked.

**The name is no longer a hazard.** railmid moved its module out of the subtree prefix, and since #235 a copy-mode `zbc update` keeps a module that matches no version zbc shipped (`packages/cli/src/utils/copy-refresh.ts:267-274`), so qom's would survive a built-in of the same name. qom's header still warns of an overwrite.

## Open questions

- Would web and cedarpad move? web's stated reason goes away. Neither has said so.
- Is a canonical-host redirect the whole need? Both instances hold one rule, and no consumer declares any other kind.

railmid's token leaves `zones` unset because its root cannot look a zone up, so it covers every zone of the account; main now takes a zone by id (#238, [cloudflare-token](./cloudflare-token.md)).

## Evidence

Consumer paths are under `.consumer-survey/repos/<id>/`; `P` is `packages/infra/environments/production`. Main is `d450030`.

- **qom** (copy mode; written 2026-09-30): `packages/infra/modules/cloudflare-redirect-rules/index.ts:8-14` (the name warning), `:23-50` (authority, per-rule writes), `:52-57` (order), `:59-60` (no destroy), `:67-100` (rule), `:104-136` (config), `:163-180` (`enabled`), `:226-253` (plan), `:265-272` (10000), `:293-305` (outputs), `:309-326` (zone and account), `:357-402` (writes, read-back); `P/qualityom-redirects.ts:46-64`; `P/qualityom-redirect-token.ts:15-29`, `:41-49`; `docs/adr/0010-www-is-canonical-and-the-apex-redirects-by-rule.md:20-31`. Applied: `docs/adr/0007-one-root-token-mints-every-credential-in-the-client-account.md:45`.
- **railmid** (subtree at 0.30.2; the module is outside it): `packages/infra/modules/cloudflare-redirect/index.ts:11-24` (why, authority, no destroy), `:33-50` (rule), `:59-75` (body), `:83-89` (query carried once), `:93-114` (config, outputs), `:116-136` (token, zone, account), `:138-155` (PUT, 10000); `P/railmid-redirect.ts:7-14`, `:38-42` (302 first), `:50-68`; `P/railmid-redirect-token.ts:21-30`, `:41`. Applied: a whole production apply with no change, recorded 2026-12-07.
- **Worker code:** web `apps/web/src/lib/apex-redirect.ts:1-21`, `apps/web/wrangler.jsonc:47-56`, `apps/web/src/worker.ts:60`; cedarpad `packages/www/src/middleware.ts:3-13`, `packages/www/src/pages/index.astro:2-5`; varnick (frozen, carried unchanged) `services/varnick-site/src/index.ts:9-11,80-91`.
- **main:** no match for `ruleset` or `dynamic_redirect` under `packages/cli/templates/infra`, `packages/cli/src` or `packages/cli/plugin`.
