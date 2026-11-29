# cloudflare-redirect — new

**Consumers:** qom, railmid (2, independent)  ·  **Declared in production by:** qom, railmid; applied not shown
**The same need, written as Worker code instead:** web, cedarpad; varnick (frozen at 2026-10-19). Read for this case, not counted.

## What they needed

A zone's Single Redirects, the entrypoint ruleset of the `http_request_dynamic_redirect` phase, declared in an instance file instead of the dashboard. Both instances are the canonical-host redirect: qom's apex to `www` as a 301, railmid's `www` to apex as a 302, with the planned 301 not yet made. Both chose a zone rule because the edge runs it before any code and before the asset layer, which answers railmid's `www` ahead of its Worker. No built-in touches rulesets.

web keeps the redirect in its Worker because zbc "can neither see nor reproduce dashboard state", and so runs the Worker before every static asset. cedarpad's is Astro middleware, which never fires for a prerendered page, so its homepage is server-rendered.

## The interface, from 2 implementations

Neither is a fork of the other.

**Agreed:** one phase of one zone; `accountId`; `zone` by name, refusing a zone in another account; `rules[]` with `description`, `expression`, a target, `statusCode` of 301, 302, 307 or 308, and `preserveQueryString`; no `destroy`, on purpose; a 10000 reported as the missing scope; built on `cloudflare-api`; a module of its own with its own token from `cloudflare-token`, not a widened deploy token.

**Disagreed:**

| | qom `cloudflare-redirect-rules` | railmid `cloudflare-redirect` |
|---|---|---|
| Undeclared live rules | reported; deleted only with `allowDelete`, default false | removed by the next apply |
| Writes | per rule (POST, PATCH, DELETE), then a read-back | one PUT of the whole entrypoint; `rules: []` clears it |
| Rule identity | `ref`, required and unique | none: the body is the set |
| Order | not converged; new rules append | as declared |
| Target | `targetUrl`: `{ value }` or `{ expression }` | `target`, an expression |
| `preserveQueryString` | required | default false; the schema refuses a query carried twice or dropped |
| `enabled` | always true | a field, default true |
| `apiToken` | required `{ from, output }` | optional, else `CLOUDFLARE_API_TOKEN` |
| Token scopes | Zone Read, Dynamic URL Redirects Read and Write; `zones` set | Zone Read, Dynamic URL Redirects Write; `zones` unset ([cloudflare-token](./cloudflare-token.md)) |

The first row decides the next three. qom rejects the whole-set PUT because it re-sends every rule the repo does not own, rebuilt from a GET, on every apply; railmid chose it so a dashboard-only rule cannot outlive an apply. Main has both habits: a PUT replaces one declared object (`cloudflare-token/index.ts:307`, `cloudflare-tunnel/index.ts:318`, `cloudflare-access/index.ts:1220`), while undeclared members of a set others also write are reported and deleted only on opt-in (`cloudflare-zone/index.ts:9-15`, `:237`; `cloudflare-access/index.ts:59`, `:284`). The cross-provider question is in [engine-undeclared-state](./engine-undeclared-state.md).

**Where only one went.** railmid's query-string refinement knows only `http.request.uri` and `.uri.path`, so a static `{ value }` target would pass it unchecked.

## What it takes upstream

A new module under `packages/cli/templates/infra/modules/`: `index.ts` converging one zone's entrypoint from the agreed config, `registry.json` with `modules: ["cloudflare-api"]`, and the catalog row that `packages/cli/src/plugin.test.ts:99-101` requires. The parts exist on main: the zone lookup and refusal (`cloudflare-zone/index.ts:768-777`), `cf()` with `CfOptions.hints` for the 10000 message (`cloudflare-api/index.ts:133-149`), `createTestContext` (`packages/cli/templates/infra/src/testing.ts:53`).

Open decisions, each constraining the next:

1. **Undeclared rules removed or reported.** Removal can be one PUT; reporting needs a stable identity per rule, such as qom's `ref`.
2. **Order.** Free with a PUT; with per-rule writes, the `position` field qom names and omits.
3. **`apiToken` required or optional.** Main has three forms: a required import (`cloudflare-zone/index.ts:219-224`), an optional one falling back to `CLOUDFLARE_API_TOKEN` (`d1/index.ts:231`), and `{ from, output }` or `{ secret }` (`cloudflare-access/index.ts:105-108`).
4. **Smaller:** `enabled`, the target's shape, and the outputs, which share only `rulesetId`. Nothing imports either instance.

**The name.** Either existing name collides with one consumer ([distribution-drift](./distribution-drift.md)). railmid's `cloudflare-redirect` sits inside its subtree prefix: until zbc-core ships that path, `zbc update` names its files as foreign, fatally under `--strict` (`packages/cli/src/commands/update.ts:183-185`); once it does, the subtree pull meets railmid's differing files there. A copy-mode `zbc update` refreshes directories by bundled name and deletes what upstream does not ship (`packages/cli/src/utils/copy-refresh.ts:80-90`, `:158-175`), so a built-in named `cloudflare-redirect-rules` would overwrite qom's, as its header expects.

## Evidence

Consumer paths are under `.consumer-survey/repos/<id>/`; main is `a38b837`.

- **qom** (copy mode): `packages/infra/modules/cloudflare-redirect-rules/index.ts:8-14` (the name hazard), `:23-34`, `:36-50`, `:52-57` (order), `:59-60`, `:67-100`, `:104-136`, `:163-180` (`enabled`), `:226-253`, `:265-272` (10000), `:293-304` (outputs: `rulesetId`, `ruleIds`, `created`, `updated`, `deleted`, `undeclared`, `changed`), `:308-326`, `:357-383`, `:389-402` (read-back); `registry.json`; `index.test.ts` (17 tests). `packages/infra/environments/production/qualityom-redirects.ts:7-11` (the header calls the file live), `:46-64`; `qualityom-redirect-token.ts:9-12`, `:24-33` (scopes; "Nothing here was exercised against the phase yet"), `:44-45`. `docs/adr/0010-www-is-canonical-and-the-apex-redirects-by-rule.md:23-31`.
- **railmid** (subtree): `vendor/zbc/modules/cloudflare-redirect/index.ts:19-30`, `:33-50`, `:59-75`, `:83-89`, `:95-114` (outputs: `zoneId`, `zoneName`, `rulesetId`, a `rules` count), `:116-119`, `:132-136`, `:138-155`; `registry.json` (no `modules` key); `index.test.ts` (8 tests). `packages/infra/environments/production/railmid-redirect.ts:7-14`, `:31-33`, `:38-42` (302 first), `:50-68`; `railmid-redirect-token.ts:6-12`, `:21-30`, `:41`.
- **Worker code:** web `apps/web/src/lib/apex-redirect.ts:4-21`, `apps/web/wrangler.jsonc:47-56`, `apps/web/src/worker.ts:48`, `:60`; cedarpad `packages/www/src/middleware.ts:3-13`, `packages/www/src/pages/index.astro:2-5`. Frozen at 2026-10-19, carried unchanged: varnick `services/varnick-site/src/index.ts:9-11,80-91`; foundry (on ryzen-9) `README.md:136`, `CLAUDE.md:237-240`, and 2321824d (2026-10-09), which removed `packages/infra/environments/ryzen-9/varnick-site.ts`. varnick-app's Worker of the same name has no redirect today (`site/src/index.ts:1-14`, `site/wrangler.jsonc:6-9`).
- **main:** no directory under `packages/cli/templates/infra/modules/` is named for redirects, and `cloudflare-zone/index.ts:5-15`, `:188-199` cover records and settings only. `packages/cli/src/utils/subtree.ts:93-97` (`git subtree pull --squash`).
