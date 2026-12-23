# host-modules: new

**Consumers:** cedarpad, ceo, claude-mitm-proxy, foundry (frozen at 2026-10-19)  ·  **Deployed in production by:** ceo (`ryzen-9-host`, `mailhost` and `workstation`, applied by hand); cedarpad and claude-mitm-proxy run scripts outside zbc; foundry applied it on ryzen-9 as of 2026-10-19

## What they needed

zbc's host family converges the machine running `zbc apply` and, through a digest-gated root script, an incus guest or an ssh host. Three consumers needed something on a machine the apply does not run on, or a kind of service it has no module for, and each built past the family: ceo ships files and units inside `remote-provision` scripts and wrote its own launchd module, claude-mitm-proxy left zbc for installers, cedarpad converges a sandbox from a script. Two more needs are carried from foundry: owning part of a file another writer changes, and confirming the running process took a change.

## The interface, from 10 implementations in 4 consumers

### A file, a unit or a binary on another machine: ceo, claude-mitm-proxy, foundry

ceo's `ryzen-9-host` environment is ten `remote-provision` instances (six in the last run) carrying 563 lines of shell: an nftables firewall, forwarding, hardening, exporters and a backup timer with their systemd units, and incus setup ([incus](./incus.md)). The module has no file field, so files travel as base64 `put` lines spliced into the script, and the script writes and enables the units. It copied none of `host-file`, `host-dir` or `systemd-unit`: those act on the applying machine, and ceo applies from a Mac.

claude-mitm-proxy's installers put a locally compiled binary (by scp), one decrypted credential and a user service on any ssh host that has only `openssl`: a launchd LaunchAgent on macOS, a systemd user unit with linger on Linux, as a non-root user. Its proxy now runs in a cluster and its docs call the host form the older one; the client installer is current. A re-run keeps the token the host already runs, since the fleet may have rotated it. Its ADR says these replaced foundry's zbc instances, to have one way onto every host.

foundry (frozen): `github-runner`'s units live in a CI guest no `systemd-unit` instance reaches, so GitHub's `svc.sh` writes them and foundry adds two drop-ins.

### A launchd agent: ceo (`mac-agent`, `qemu-vm`), claude-mitm-proxy

New this run. ceo's `mac-agent` keeps two launchd agents of the invoking user on the Mac that applies it: a metrics agent from a pinned, checksummed zip, and a small reader script run every few seconds. Its config is mostly that one agent's (`alloy`, `alloyConfig`, `reader`, `readerIntervalSeconds`); the general part is `name`, `hostModel`, `stateDir` and `launchAgentsDir`. It restarts an agent only when its file, plist or pin differs, and refuses to run as root or on another hardware model. With `qemu-vm` ([incus](./incus.md)) and claude-mitm-proxy's installers, launchd now has three implementations in two consumers and no module. All three write a plist and load it for the user. One lasting finding: `launchctl bootstrap` right after a `bootout` answers error 5 for a moment, so it has to be retried.

### Part of a file: foundry (frozen), claude-mitm-proxy

foundry's `claude-settings` and claude-mitm-proxy's `edit_json` share four rules: read the document, change only owned entries and write the rest back; refuse an unparseable file; name owned entries so they can be removed; keep what another writer set. claude-mitm-proxy owns entries a level down (`env.<KEY>`), merges `NO_PROXY` as a union, and writes through a temporary file and a rename; foundry owned `hooks` entries but replaced other declared keys whole and wrote in place. As of 2026-10-19 they collided in one `~/.claude/settings.json` on ryzen-9, where foundry's next apply would delete claude-mitm-proxy's keys.

### The running process: foundry (frozen)

The file converged and the process reading it did not. `prometheus-reload` reloads a bind-mounted config through the API and checks Prometheus's last-reload gauge; `github-runner` compares a Listener's `/proc/<pid>/environ` and restarts it once idle; a `RemainAfterExit` oneshot importing a changed `host-file` script was not rerun.

### A sandbox as a second deploy target: cedarpad

`deploy-sandbox.sh` (223 lines) is a hand-written converge outside zbc: build an image from `git archive` of a ref, refuse a sandbox whose shape is not the declared one, create it or replace its image, set the egress allow-list and remove entries no longer listed, then check the running commit. It has the `--dry-run` zbc lacks ([engine-apply-scope](./engine-apply-scope.md)). The bearer the sandbox stores at create is also a Worker secret in `production/canvas.ts`, with no edge between the two. Nobody tried a module.

### One consumer each: foundry (frozen)

| Module | Converges | On main |
|---|---|---|
| `github-runner` (8 instances) | runners in an incus guest, with memory and job-hook drop-ins | nothing |
| `apt-packages` (4 instances) | Debian packages on the apply host, read back from dpkg | `apt-get` only inside a provision script (`provision-core/index.ts:67-71`) |
| `git-worktree` (none since 2026-09-09) | a permanent worktree, created once | nothing |

## What it takes upstream

1. **Files and a service over ssh.** `remote-provision` pipes one script to `ssh … bash -s` (`remote-provision/index.ts:154-176`), as `root` by default (`:87`), with packages only through `apt-get` and no file or binary field (`:83-98`). It reruns the whole script when the digest moves (`:144-147`), so it cannot keep state the host has since changed. `systemd-unit` and `host-file` write only on the applying machine (`systemd-unit/index.ts:28-41`; `host-file/index.ts:31-40`). Missing: a file or artifact delivery and a unit written on the far side. Nothing on main covers nftables.
2. **A launchd agent**, the counterpart of `systemd-unit`: nothing on main matches `launchd|launchctl|LaunchAgent`.
3. **A credential file from an import.** `host-file` takes its content inline or from `secrets.yaml`, never from an imported output, so `cloudflare-tunnel` writes its own (`cloudflare-tunnel/index.ts:48-62,127-129`), while `cloudflare-tunnel/registry.json:10` still advises "a file-converging module".
4. **Part of a document.** `host-file` rewrites the whole file in place when the bytes differ (`host-file/index.ts:31-40`) and nothing merges entries. A sibling or mode on the four rules, with an atomic write. Open: removing a key no longer declared.
5. **The running process.** `systemd-unit` restarts only when its own unit text changed, else starts (`systemd-unit/index.ts:58-59`), and `docker-compose-stack` runs `up -d` (`docker-compose-stack/index.ts:20-30`). `host-file` and the plugin catalog say `changed` exists so an importer can restart (`host-file/index.ts:8-10`; `plugin/skills/zbc/modules.md:92-93`), but neither module reads its context (`systemd-unit/index.ts:27`, `docker-compose-stack/index.ts:20`), so an imported change restarts nothing. The catalog also says `vm-provision` converges files and units (`:85`), which it has no field for.
6. **cedarpad's sandbox**: no module exists, and the tool is one only Zabaca runs.
7. **`github-runner`, `apt-packages`, `git-worktree`**: new modules from foundry's shapes; foundry kept them out of zbc-core on purpose. A deregistering `destroy` is still open.

The installers' credentials come from a root `secrets.yaml` no module reads ([cli-gaps](./cli-gaps.md)).

## Closed since the last run

- **A check on the applying machine before anything is sent** (`localCheck` on `remote-provision`): #244. ceo dropped its fork and uses it.
- **The environment a local command sees** (`host-exec` passes `env`): #244. ceo dropped its fork.

## Evidence

Main is `d450030`; module paths are under `packages/cli/templates/infra/modules/`, `plugin/` under `packages/cli/`. Consumer paths are under `.consumer-survey/repos/<id>/`.

- **ceo** (`2ece5ca`; paths under `packages/infra/`). Applied by hand: CI applies five `production` instances only (`.github/workflows/production.yml:138,167,197,226,256`).
  - Host configuration as shell: ten `environments/ryzen-9-host/host-*.ts`; `files/*.sh` (14 scripts, 563 lines); file delivery `lib/render.ts:20-22` and `lib/preamble.sh:11-12`. Five more `remote-provision` instances are under `environments/mailhost/`.
  - `mac-agent` (novel, 333 lines; applied 2026-12-13): `modules/mac-agent/index.ts:22-38` (what applying again does, what it refuses), `:54-79` (config), `:193-212` (the retried `bootstrap`); instance `environments/workstation/mac-agent.ts:30-39`.
  - Closed: `localCheck` in use, `environments/ryzen-9-host/host-mac-data-dir.ts:30`.
- **claude-mitm-proxy** (`f15754d`): `docs/adr/0005-a-proxy-host-gets-a-compiled-binary-over-ssh.md:3,7-11,15-27,32-33`; `scripts/install-proxy.sh:96-119`; the older host form, `scripts/install-central.sh:2`; transports and `remote_put`, `scripts/lib.sh:19-49`; launchd and systemd user services, `scripts/remote/lib.sh:45,81`; the kept token, `scripts/remote/proxy-setup.sh:60,67`; `edit_json`, `scripts/remote/lib.sh:154`; `NO_PROXY` union and owned keys, `scripts/remote/client-setup.sh:45-50,297,385-387`. Not observable here: any host, or foundry's side of the revert.
- **cedarpad** (`2b594c0`): `packages/canvas/scripts/deploy-sandbox.sh:8-18` (the steps), `:47-53` and `:104-114` (`--dry-run`), `:88-99` (shape), `:120-129` (the bearer), `:167-184` (create or replace), `:186-201` (allow-list), `:218-222` (the commit check); `packages/canvas/sandbox/workspace.env`; `packages/infra/environments/production/canvas.ts:71-79`.
- **foundry** (frozen at 2026-10-19; carried unchanged from that run; paths under `packages/infra/`):
  - `claude-settings` (2026-08-07, `d2189c0e`): `modules/claude-settings/index.ts:20-25,89-180,207-227`; `environments/ryzen-9/claude-code-settings.ts:65-68,84-93`; ADR-0018:36-39; `enabledPlugins` left undeclared, `CLAUDE.md:535-545`.
  - `prometheus-reload` (2026-08-18, `18977b8f`): `modules/prometheus-reload/index.ts:6-41,112-132,153-204`; `environments/ryzen-9/monitoring-reload.ts:18-25`.
  - `github-runner` (2026-07-31, `78386ae1`; guest mode 2026-08-03, `5f1385ef`; environment check 2026-08-22, `27a1f77f`): `modules/github-runner/index.ts:8-36`, `.runner` match `:63-73`, token on argv `:111,127` against the comment at `:378-379`, drop-ins `:151-360` (idle guard `:194-205`, environ check `:329-354`), config and output `:512-541`, `ctx.secrets` `:543-544`. The eight `environments/ryzen-9/gh-runner-*.ts` declare runners for seven Zabaca repos and one other organisation's.
  - `hardening`: `environments/ryzen-9/hardening.ts:1-2,7,19-22,28`; `hardening-script.ts:30-31`; ADR-0006:7.
  - `apt-packages` (2026-08-15, `006b4b19`): `modules/apt-packages/index.ts:5-131`, config and outputs `:78-93`; instances `incus-packages.ts`, `tmux.ts`, `rclone.ts` and `cloudflared.ts:16-26`.
  - `git-worktree` (2026-08-06, `6f1ebaa1`): `modules/git-worktree/index.ts:5-24,47-111,163-213`; instances removed in `4d50a4d8` (ADR-0029:24-28).
  - 41 files under `environments/ryzen-9/` instantiated a host-family built-in. The bar: ADR-0028:1 and `CLAUDE.md:197-200`.
  - ryzen-9, read live in that run (key names only): `~/.claude/settings.json`'s `env` held one foundry key and five of claude-mitm-proxy's.
- **main, absences:** no match for `launchd|launchctl|LaunchAgent`, `nftables`, `prometheus|/-/reload|last_reload` or `dpkg` under `packages/cli/templates/infra/`, nor for `actions-runner|registration-token|svc\.sh|Runner\.Worker` under `packages/cli/templates/` or `packages/cli/src/`.
- Linked, not counted: varnick-app's `install-peer.sh` converges a systemd user unit ([tailscale](./tailscale.md)).
