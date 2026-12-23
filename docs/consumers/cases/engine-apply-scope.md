# engine-apply-scope: engine

**Consumers:** cedarpad, ceo, claude-mitm-proxy, croft, employee-hr, foothill-metabolic, games, leeandco, lov, radiolo, railmid, web (12)  ·  **Deployed in production by:** applied: ceo (by name, recorded in its runbooks), foothill-metabolic (CI applies one instance by name), cedarpad (every release), lov, railmid, web. Declared: croft, games, radiolo, and claude-mitm-proxy, whose environment is frozen. leeandco's rules are runbook steps.

`zbc apply <env>` applies every instance in one directory of one project, in
`imports` order, and stops at the first failure. Twelve consumers need
something that rule cannot say. Nearly all of it is prose beside an instance;
the code is ceo's `talos-check` module and two ceo modules that warn where they
would throw.

## What they needed

1. **An edge that orders or asserts without applying.** ceo, lov, radiolo.
   ceo's workloads import a read-only check that the machine layer is as
   declared and Ready, because importing the node itself would converge it. lov
   connects its Worker and its mail zone in neither direction, since either
   import would carry one into every deploy of the other. radiolo leaves its
   zone out of its Worker's imports so a deploy cannot converge a client's DNS.
   Only ceo asserts anything; the other two write the order down.
2. **An edge to something zbc cannot name.** Another repository: croft, games
   and claude-mitm-proxy route a hostname whose DNS record zbc's own production
   declares ("this instance assumes it exists"); lov needs two applies in
   another repo first; employee-hr's jobs run in another repo's cluster.
   Another environment: leeandco's `space` must be applied before one
   `production` instance, or that instance takes a name the first one needs.
3. **An instance a whole-environment apply must not take.** ceo, on both its
   cluster environments: "Apply by name, never the whole environment".
   foothill-metabolic's CI names one instance, because applying another is a
   mail cutover. leeandco: "Never a bare `apply space`". lov's deploy script is
   a whole apply, so it carries the mail routing with it.
4. **A dry run.** ceo, radiolo, railmid and web each say zbc has none, and each
   found a stand-in: `kubectl diff --server-side` and a read-only `plan` action
   (ceo), a `dig` comparison and a test pinning the records (radiolo), applying only
   the bucket's instance (railmid), wrangler's list of pending migrations (web).
5. **Verify one instance before applying the next.** cedarpad: apply the
   Worker, prove a second deploy target serves the same commit, tag, then
   apply the public site, so the page never advertises a version that is not
   live. employee-hr applies its app before the site that links to it.
6. **Keep going past an instance that cannot apply.** ceo only: two modules
   warn and return when a credential is absent, because a throw "would stop
   every later instance".
7. **Files beside instances.** radiolo keeps its tests in another directory,
   because every `*.ts` in an environment must export an instance.

## The interface, from twelve implementations

- **Where they agree:** `imports` means "apply that too", which is too much
  when the dependency is a node, a mail zone or a client's DNS.
- **Where they disagree:** ceo asserts state first; lov and radiolo only order.
  The exclusion in need 3 has four spellings (a workflow argument, runbook
  sentences, a comment, an environment of its own) and none is on an instance.
- **One data point, not three:** croft, games and claude-mitm-proxy carry one
  comment about one zone file.

## What it takes upstream

Facts about main, not a design. None of these moved this run except 4 and 5.

1. **`imports` is the only edge, and it applies.** No ordering-only or
   assert-only form (`types.ts:301, 337`); a targeted apply takes its
   transitive imports (`engine/resolve.ts:39-53`).
2. **No edge leaves the directory.** Discovery reads one environment of one
   project (`engine/discover.ts:16-41`), and an import not found there is an
   error (`engine/resolve.ts:68-78`). Main lets a credential cross environments
   (#243, #244), not an edge.
3. **Nothing on an instance keeps it out of a full apply.** The options are
   `name`, `config`, `imports`, `ephemeral`, `retain` (`types.ts:298-331`).
4. **No plan.** `zbc list <env> --check` (#250, #318) reads every config and
   calls no provider (`engine/check.ts:21-47`). `apply` has no such option
   (`commands/apply.ts:15-37`), and `cloudflare-zone` compares only inside a
   writing apply (`cloudflare-zone/index.ts:870-895`).
5. **No step between two instances.** `deployCheck` (#237) reads the deploy
   back inside the Worker's own apply, so an importer waits
   (`cloudflare/index.ts:1106, 1534-1558`). A tag, a script or another target
   still has no place, and the importer would redeploy the Worker each time.
6. **The first failure ends the apply** (`engine/apply.ts:142-161`).
7. **Every `*.ts` is an instance** (`engine/discover.ts:25, 34-36`), now
   documented in the plugin.

Open:

- Is an assert-only edge the engine's, or is a check module, as ceo's, enough?
- Would a cross-repo edge name another project's instance, or declare an
  assumption this project checks for itself?
- Is "by name only" a property of the instance, as `retain` is, or of the
  workflow that runs the apply?

Owned elsewhere: `apply <env> a b` dropping the second name is
[cli-gaps](./cli-gaps.md)'s; one hostname with owners in two repos is
[cloudflare-zone](./cloudflare-zone.md)'s; turning mail routing off is
[cloudflare-email](./cloudflare-email.md)'s.

## Closed since the last run

- **#250**, **#318**: a config is checked without applying. leeandco uses it.
- **#237**, `deployCheck`: a Worker's apply waits until the new deploy serves.
  cedarpad has it vendored and unused: its default workspace is self-hosted, so
  its own poll does not run either.
- radiolo's "never a whole-environment apply": the rule has lapsed, since the
  token it waited for is stored.

## Evidence

Comments, runbooks and one novel module, not forks, so no `nearestRev`. Main is
d450030: `engine/` and `commands/` are under `packages/cli/src/`, `types.ts` is
`packages/cli/templates/infra/src/types.ts`, modules are under
`packages/cli/templates/infra/modules/`.

- **cedarpad** (2b594c0; applied, each release):
  `.claude/skills/release/SKILL.md:22-26, 268-278`.
- **ceo** (2ece5ca; applied by name): `packages/infra/modules/talos-check/index.ts:6-12`,
  four instances under `packages/infra/environments/ryzen-9/`, e.g.
  `machine-check.ts:4-12`; "never the whole environment" at
  `packages/infra/environments/ryzen-9-host/README.md:27`, and
  `ryzen-9/README.md:141-142`; no plan at `ryzen-9/README.md:2371, 2395, 4533`;
  the `plan` action at `packages/infra/modules/talos/index.ts:1107`; warn, not
  throw, at `packages/infra/modules/r2-keys/index.ts:76-82` and
  `neon/index.ts:29-31`.
- **claude-mitm-proxy** (f15754d; declared, frozen):
  `packages/infra/environments/production/fleet.ts:16-19`.
- **croft** (4b71caa; declared):
  `packages/infra/environments/production/site.ts:8-11`.
- **employee-hr** (9d386e1; described only): `AGENTS.md:83-87`;
  `apps/leave-guide/README.md:423-429`.
- **foothill-metabolic** (51c7423; applied by CI by name):
  `.github/workflows/production.yml:33`;
  `packages/infra/environments/production/foothill-email.ts:8-11, 20-24`.
- **games** (bf2d7f8; declared):
  `packages/infra/environments/production/games.ts:12-15`.
- **leeandco** (3d4d3a2; runbooks): `docs/runbooks/apply-order.md:66, 69-73`;
  `docs/runbooks/space-install.md:23`.
- **lov** (8295085; applied): `packages/infra/environments/production/lov-email.ts:12-18, 31-34`;
  `package.json:11`.
- **radiolo** (417c060; declared):
  `packages/infra/environments/production/admin.ts:46-48`, `admin-access.ts:46-49`;
  `docs/runbooks/first-rollout-admin.md:26-49`;
  `packages/infra/tests/admin.test.ts:24-26`, `zone.test.ts:14-19`.
- **railmid** (a78f08e; applied): `docs/runbooks/tapes-bucket.md:71`.
- **web** (59fc638; applied): `CLAUDE.md:91-92`.
- **zbc**: the record three consumers assume is in its own
  `packages/infra/environments/production/zabaca-zone.ts:83, 85, 87`.
