# engine-apply-scope — engine

**Consumers:** cedarpad, ceo, claude-mitm-proxy, croft, employee-hr, foothill-metabolic, games, leeandco, lov, radiolo (10)  ·  **Deployed in production by:** foothill-metabolic (applied: its CI applies one instance by name). The rest is declared in production, as comments on instance files and steps in runbooks. employee-hr's cluster jobs are described only: nothing in its checkout declares them.

Nearly all of this is prose. ceo's `talos-check` module and two modules that warn where they would throw are the only code.

## What they needed

`zbc apply <env>` applies every instance in one directory of one project, in `imports` order, and stops at the first failure. Ten consumers need something that rule cannot say, and wrote it down beside the instance.

1. **An edge that orders or asserts without applying.** ceo built a module for it: `talos-check` is a read-only check that the machine layer is as declared and Ready, failing in about fifteen seconds, imported by every workload, because importing the node itself "would make `zbc apply ryzen-9 telegram` converge the node first". radiolo leaves its zone out of its Worker's imports "on purpose: importing it would make every deploy of the admin also converge the client's whole DNS zone". lov leaves its Worker and its mail zone unconnected in both directions and writes the order as two commands. radiolo and lov assert nothing.
2. **An edge to something zbc cannot name.** Another repository: croft, games and claude-mitm-proxy each route a hostname whose DNS record is declared in zbc's own environment, with the same comment ("this instance assumes it exists"); lov needs another repo's two applies to run first; employee-hr's scheduled jobs and their credentials are declared in a cluster another repo owns. Another environment: leeandco's `space` must be applied before one `production` instance, because both create one record. A name inside one environment: leeandco's inbound routing names its Worker by string, so the runbook holds the order.
3. **An instance a whole-environment apply must not take.** foothill-metabolic's CI applies one instance by name, because applying another "IS THE MX CUTOVER". leeandco: "Never a bare `apply space`". radiolo: never a whole-environment apply until a later runbook step. lov: its deploy script is a full apply and so carries the routing with it. ceo keeps a whole environment for one instance ([tailscale](./tailscale.md)).
4. **A dry run.** radiolo only: "`apply zone` has no dry run, and it converges every declared record". A manual `dig` step and a test pinning seven records stand in.
5. **Verify one instance before applying the next.** cedarpad only: its release applies one Worker, proves it is serving, tags, and only then applies the public site, so the page never advertises a version that is not live. employee-hr runs its checks before a deploy and an end-to-end script after, by hand.
6. **Keep going past an instance that cannot apply.** ceo only: two modules return outputs and warn when their credential is absent, because "zbc rethrows the first instance failure, so an instance that threw here would stop every later instance".
7. **Files beside instances.** radiolo keeps tests in another directory and pins the listing, because every `*.ts` in an environment must default-export an instance. ceo meets the same rule ([distribution-drift](./distribution-drift.md)).

Linked, owned elsewhere: reading back what is serving and guarding which commit an apply builds, including leeandco's apply from a stale checkout ([cloudflare](./cloudflare.md)); a Worker in another repo named by literal at foothill-metabolic, and employee-hr's sending domain onboarded by another repo's apply ([cloudflare](./cloudflare.md)); qom's three applies by name around a migration, closed by #193 ([d1](./d1.md)); web importing an instance partly to force order ([cloudflare-access](./cloudflare-access.md)).

## The interface, from ten implementations

Where they agree: `imports` means "apply that too", which is too much when the dependency is a node, a client's DNS zone or a mail zone. The three who say so are independent (ceo, radiolo, lov).

Where they disagree: ceo asserts state before a workload applies; radiolo and lov only order. The exclusion in need 3 is five independent statements with five spellings: an instance argument in a workflow file, three runbook sentences, a separate environment. Nothing on any instance records it.

The cross-repo record in need 2 is one data point about the interface, not three: one zone file, one comment copied into three repos.

## What it takes upstream

Each is a fact about main, not a design.

1. **`imports` is the only edge**, and it applies. `InstanceOptions.imports` and `ModuleInstance.imports` (`types.ts:266,302`) have no ordering-only or assert-only form; a targeted apply takes the target and its transitive imports (`engine/resolve.ts:37-53`). ADR-0013's `ready` probes an instance that was applied; it does not replace applying it (`docs/adr/0013-readiness-is-a-precondition-of-the-imports-edge.md:5`).
2. **No edge leaves the directory.** Discovery reads one environment directory of one project (`engine/discover.ts:16-41`), and an import not found there is a hard error (`engine/resolve.test.ts:87-96`).
3. **Nothing on an instance keeps it out of a full apply.** `InstanceOptions` is `name`, `config`, `imports`, `ephemeral`, `retain` (`types.ts:263-296`). `--only a,b` (`commands/apply.ts:26-30`) names what one run includes; it records nothing.
4. **No dry run or plan.** `zbc apply` takes `env`, `instance`, `--only` and `--json` (`commands/apply.ts:15-37`). `cloudflare-zone` computes a plan (`cloudflare-zone/index.ts:816`) only inside a writing apply.
5. **The first failure ends the apply** (`engine/apply.ts:157-160`); there is no keep-going, and a module is not told whether it was named on the command line.
6. **Every `*.ts` is an instance** (`engine/discover.ts:25,34-36`).
7. **No step between two instances** to hang a verification on; the read-back itself is [cloudflare](./cloudflare.md)'s.

Partly closed by #193: lov's "never `zbc destroy production lov-email`" is what `retain` (`types.ts:295`) says, and `cloudflare-email` defines the `destroy` it would guard (`cloudflare-email/index.ts:452`). lov's copy-mode engine predates it. Turning routing off is still not expressible: the module converges routing only when `enableRouting` is true (`:307`).

Open:

- Does an assert-only edge belong to the engine, or is a consumer-written check module, as ceo's is, the answer?
- Would a cross-repo edge be a reference to another project's instance, or a declared assumption this project checks for itself?
- Is "operator-applied only" a property of the instance, as `ephemeral` and `retain` are, or of the workflow that runs the apply?

## Evidence

Comments, runbooks and one novel module, not forks, so no `nearestRev`.

- **cedarpad** (aa55fa6; script): `.claude/skills/release/SKILL.md:26,268-277`.
- **ceo** (88a55e3; declared, nine `talos-check` instances in one environment): `packages/infra/modules/talos-check/index.ts:9-10`; `packages/infra/environments/ryzen-9/machine-check.ts:4-12`; `packages/infra/modules/r2-keys/index.ts:63-70,384-385`; `packages/infra/modules/neon/index.ts:757-758`.
- **claude-mitm-proxy** (83a56a7; declared): `packages/infra/environments/production/fleet.ts:18-19`.
- **croft** (893d8c9; declared): `packages/infra/environments/production/site.ts:10`; `croft-deploy-token.ts:5`.
- **games** (5dee3a4; declared): `packages/infra/environments/production/games.ts:14`; `games-deploy-token.ts:7`.
- **employee-hr** (efc8344; described only for the jobs, by hand for the gates): `apps/leave-guide/sources/bin/secrets.sh:13-14`; `apps/leave-guide/sources/README.md:334-336`; `AGENTS.md:55-56,63-64`.
- **foothill-metabolic** (1637bc0; applied by CI by name): `.github/workflows/production.yml:33`; `packages/infra/environments/production/foothill-email.ts:8-11,23-24`.
- **leeandco** (eaa5958; runbooks): `docs/runbooks/apply-order.md:66,73`; `docs/runbooks/space-install.md:23`; `.claude/skills/deploy-leeandco/SKILL.md:46,51`.
- **lov** (e09972f; declared; copy mode at CLI 0.23.1): `packages/infra/environments/production/lov-email.ts:12-18,31-37,54-57`.
- **radiolo** (da9abf9; declared): `packages/infra/environments/production/admin.ts:46-48`; `docs/runbooks/first-rollout-admin.md:16-19,28`; `packages/infra/tests/admin.test.ts:24-25,291`; `packages/infra/tests/zone.test.ts:18-19`.
- **main** at a38b837: `engine/` and `commands/` are under `packages/cli/src/`, `types.ts` is `packages/cli/templates/infra/src/types.ts`, modules are under `packages/cli/templates/infra/modules/`. The record three consumers assume is declared in zbc's own `packages/infra/environments/production/zabaca-zone.ts:83,85,87`.
