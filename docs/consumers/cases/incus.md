# incus — new

**Consumers:** ceo, foundry (frozen at 2026-10-19)  ·  **Deployed in production by:** ceo declares it (`vm-image` 8 instances and `qemu-vm` 1 in environment `ryzen-9`; the daemon setup in `ryzen-9-host`), applied by hand, not shown; foundry applied the daemon side on ryzen-9 as of 2026-10-19

The daemon side is one lineage, established and not inferred: ceo's `host-incus` instance and its script both say they were moved from foundry's `incus-listener`, project and trust instances and the metrics part of its hardening script. The guest side is ceo's alone.

## What they needed

Two halves. The far end of `vm`'s `target: { remote, project }`, which `incus-core` says "assumes a daemon someone configured by hand": the daemon listening on the network, a project to scope client certificates to, each identity restricted to it, and metrics. And a guest that `vm` cannot make: a machine that boots a pinned disk image as it is, with no cloud-init, no shell and no agent to provision over.

## The interface, from 6 implementations

### The daemon — foundry (frozen), then ceo, one lineage

foundry had three modules run on the box:

| Module: config → outputs | What it held to |
|---|---|
| `incus-listener`: `port`, `tokenExpiry` → `address`, `tokenExpiry`, `changed` | binds the tailnet address only; owns and reads back two server keys; refuses a zero expiry |
| `incus-project`: `name`, `config` → `name`, `created`, `changed` | converges only declared keys; refuses `default`; no `destroy` |
| `incus-trust`: `name`, `projects` → `name`, `projects`, `state`, `changed` | every identity restricted; an existing entry checked, never adopted; apply mints no token |

ceo does the same jobs as 102 lines of shell in one `remote-provision` instance, applied over ssh from another machine: the listener on the tailnet address, the metrics endpoint on loopback, one project with two feature keys, a trust entry that is checked and refused when unrestricted or scoped wider, and a metrics certificate made on the box and trusted as `--type=metrics`. It adds what foundry's modules never did: removing identities, a project and a pool nothing uses, each only while it holds nothing. The shell as a carrier is [host-modules](./host-modules.md)'s.

Both keep enrolment outside apply, as an act a person runs. foundry's printed the single-use token once; ceo's pipes it into `incus remote add` and never prints it.

### An image guest — ceo

`vm-image` is an incus VM from a qcow2 image at a pinned https URL, checked against a SHA-256 before import. Config `name`, `target`, `image { alias, sha256, url }`, `cpu`, `memory`, `disk`, `address`, `autostart`, `autostartPriority`, `owner`, `incusConfig`, `extraDisks`, `allowDestroy`; outputs `name`, `project`, `address`, `created`, `changed`, `imageImported`. Its header argues a sibling of `vm`, not a mode of it: a mode would make `sshUser` optional and the outputs a union, and `vm-provision` could be pointed at a guest it cannot provision.

Three rules: only declared keys are compared, so a machine made by hand is adopted by declaring it as it is; a running machine whose CPU, memory, disk or address differ is refused, with the differences named, and changed only by the `restart` action, declared irreversible; `destroy` refuses without `allowDestroy: true`.

`qemu-vm` keeps the same contract on a Mac: QEMU on Apple's hypervisor under a launchd user agent, with `hostModel`, a hardware address and a `socket_vmnet` socket in place of the incus keys, and the same `restart` and `allowDestroy`.

To build `vm-image`, ceo added `export` to five names in its `vm` copy: `INCUS_MAX_BUFFER`, `Daemon`, `daemonFor`, `IncusInstance`, `inspect`. No ceo instance uses `vm` itself.

### The client's identity — ceo, foundry (frozen)

incus keys an identity to a config directory. Five ceo instance files set `process.env.INCUS_CONF` before the module loads, which is what its `host-exec` edit exists for ([host-modules](./host-modules.md)).

## What it takes upstream

1. **Three daemon modules beside `incus-core`**: project, trust, and a server-config module for the listener, with metrics as a third key and a `--type=metrics` certificate mode. `incus-core/index.ts:17-20` says nothing in zbc converges the daemon, and `git grep -E 'project (create|set|delete)|trust (add|remove|revoke)|add-certificate|https_address|metrics_address'` over `packages/cli/templates/` and `packages/cli/src/` hits only a help transcript (`incus-core/incus-config-set.help.txt:14`) and a comment (`incus-core/index.ts:38`). Open: foundry's ran on the box and ceo's runs over ssh, so the transport is undecided; and whether removing what nothing uses belongs here or to [engine-undeclared-state](./engine-undeclared-state.md).
2. **Enrolment as an action** on the trust module (`engine/actions.ts:106-116` parses the declared config outside apply). ceo's version shows the token need not be printed; a printed one is [engine-credential-lifecycle](./engine-credential-lifecycle.md)'s.
3. **An image guest.** `vm` requires `sshUser` (`vm/index.ts:499`) and waits for cloud-init through the guest agent (`:444-470`). Either `vm-image` as a sibling, or the five names exported: they are module-private on main (`vm/index.ts:38,64,92,306,320`).
4. **A workstation hypervisor**: nothing on main matches `qemu|socket_vmnet`. It needs launchd, which main also lacks ([host-modules](./host-modules.md)).
5. **Which certificate an apply presents.** No `target` field or documented convention names the config directory; `INCUS_CONF` appears nowhere under `packages/cli/templates/` or `packages/cli/src/`.
6. **vm-provision: a check declared with the provision** (foundry, frozen). It skips a run whose digest marker matches unless `force` is set, and reads nothing back (`vm-provision/index.ts:92-93,141`). foundry's tests `incus exec` into CI guests to check what a provision declared.
7. **Docs describing callers zbc does not have**: four `incus-core` exports (`incus-core/index.ts:131,146,181,193`) have no caller outside that directory.

The listener depends on Tailscale, which main has no module for ([tailscale](./tailscale.md)).

## Evidence

Main is `a38b837`; bare `<module>/index.ts` is under `packages/cli/templates/infra/modules/`, `engine/` under `packages/cli/src/`. Consumer paths are under `.consumer-survey/repos/<id>/`.

**ceo** (`88a55e3`; paths under `packages/infra/`; nothing here is applied by CI)

- Lineage: `environments/ryzen-9-host/host-incus.ts:5-8`; `environments/ryzen-9-host/files/incus.sh:1-4`.
- The daemon as shell: `files/incus.sh:11-22` (listener and metrics address), `:25-32` (project), `:36-47` (trust, check only), `:51-63` (metrics identity), `:70-92` (removals), `:96-101`; instance `host-incus.ts:16-19`.
- Enrolment: `environments/ryzen-9-host/scripts/incus-enrol.sh:2-4,11-14`.
- `vm-image` (novel, 559 lines): `modules/vm-image/index.ts:10-20` (imports from `vm`), `:34-43` (sibling, not mode), `:46-73` (what applying again does), `:92-93,146` (`allowDestroy`), `:99-146` (config), `:510-517` (outputs), `:520-527` (`restart`), `:530-535` (`destroy`). Eight instances: `environments/ryzen-9/{vm,ci-vm,db-vm,w1-vm,w2-vm}.ts` and three more; a remote `target` at `environments/ryzen-9/vm.ts:33-45`.
- `qemu-vm` (novel, 445 lines): `modules/qemu-vm/index.ts:10-22,24-38,75-105,293-304,407,418-423,430-433`; one instance, `environments/ryzen-9/mac-vm.ts`.
- `vm` (divergent, exports only): `modules/vm/index.ts:42,68,96,310,324`. No environment has a `vmModule` instance.
- `INCUS_CONF`: `environments/ryzen-9/{vm,ci-vm,db-vm,w1-vm,w2-vm}.ts`, at `vm.ts:7-10`.

**foundry** (frozen at 2026-10-19; carried unchanged from that run; read then at ef1d3e14)

- Modules, all 40719103 (2026-08-18), under `packages/infra/modules/`:
  - `incus-listener/index.ts:14-48,66-96,109,136-201`; foundry ADR-0027:64-73,86-90
  - `incus-project/index.ts:21-51,83-152`; `environments/ryzen-9/incus-project-zabaca.ts:20-33`; `LEARNINGS.md:513-582`
  - `incus-trust/index.ts:17-68,122-135,224-335`, its apply read-only since da1a626c (2026-08-18); instances `ryzen-9/incus-trust-cedarpad.ts`, `incus-trust-cedarpad-mac.ts:9-17` and `incus-trust-agent-lab.ts`; foundry ADR-0026:10-15 and ADR-0027:39-44,108-120.
- The order and scope rules: `environments/ryzen-9-incus-remote.test.ts:166-172,190-207`.
- `scripts/incus-enrol.ts:25-31,77-101,114-179` (da1a626c); `scripts/incus-onboard.ts:9-43,154-232` (dbb38be2, 2026-08-19). `vendor/zbc/src/types.ts:13-20`: the vendored engine has no `actions`.
- Metrics (7cdf1a3a, 2026-08-03): `environments/ryzen-9/hardening-script.ts:30-34,347-361`; `services/monitoring/prometheus/prometheus.yml:58-68`.
- In-guest checks: cdc016ca (2026-09-14), 51031018 (2026-09-15) and 28e31c26 (2026-10-12). Tests: `environments/ryzen-9-live-ci-node.test.ts:44-56,78-129`, `ryzen-9-live-ci-tooling.test.ts:41-55`, `ryzen-9-live-ci-compaction.test.ts:25-34`. The vendored `force`: `vendor/zbc/modules/vm-provision/index.ts:84,134`.

**Others**

- cedarpad and agent-lab held identities on this daemon in the last run. Both are gone: cedarpad's `workspace` environment is no longer in its checkout, and ceo's script removes the three identities (`files/incus.sh:66-76`). agent-lab launched one throwaway guest by hand with the vendored `vm` unused; not counted.
- ceo's `talos` and `kube-apply` run on these guests ([talos-kubernetes](./talos-kubernetes.md)).
