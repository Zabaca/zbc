# host-modules — new

**Consumers:** cedarpad, ceo, claude-mitm-proxy, foundry (frozen at 2026-10-19)  ·  **Deployed in production by:** ceo declares it (`mailhost`, `ryzen-9-host`; applied by hand, no apply shown); cedarpad and claude-mitm-proxy run scripts outside zbc; foundry applied it on ryzen-9 as of 2026-10-19

## What they needed

zbc's host family converges the machine running `zbc apply` and, through a digest-gated root script, an incus guest or an ssh host. Three consumers needed something on a machine the apply does not run on, and each built past the family: ceo ships files and units inside `remote-provision` scripts, claude-mitm-proxy left zbc for installers, cedarpad converges a sandbox from a script. Two needs are carried from the last run: owning part of a file another writer changes, and confirming the running process took a change. Nothing here has closed since 2026-09-02.

## The interface, from 11 implementations in 4 consumers

### A file, a unit or a binary on another machine — ceo, claude-mitm-proxy, foundry

ceo's `ryzen-9-host` environment is six `remote-provision` instances carrying 392 lines of shell: an nftables firewall, forwarding, hardening, exporters with their systemd units, and incus setup ([incus](./incus.md)). The module has no file field, so files travel as base64 `put` lines spliced into the script, and the script writes and enables the units. It copied none of `host-file`, `host-dir` or `systemd-unit`: those act on the applying machine, and ceo applies from a Mac.

claude-mitm-proxy's installers put a locally compiled binary (by scp), one decrypted credential and a user service on any ssh host that has only `openssl`: a launchd LaunchAgent on macOS, a systemd user unit with linger on Linux, as a non-root user. A re-run keeps the token the host already runs, since the fleet may have rotated it. Its ADR says these replaced foundry's zbc instances on ryzen-9, to have one way onto every host with no host-side dependencies; the revert is not visible in this checkout.

They agree `remote-provision` is zbc's only ssh transport. ceo uses it as an opaque script runner; claude-mitm-proxy left it. foundry (frozen): `github-runner`'s units live in a CI guest no `systemd-unit` instance reaches, so GitHub's `svc.sh` writes them and foundry adds two drop-ins.

launchd has two independent users and no module: claude-mitm-proxy here, and ceo's `qemu-vm` ([incus](./incus.md)).

### A check before anything is sent — ceo

ceo added `localCheck` to its `remote-provision` copy: a command run on the applying machine, from the project root, before any ssh. A non-zero exit stops the apply with nothing sent, and it runs on every apply, including ones the digest would skip. Its one use refuses a rotation that left two copies of one password different.

### The environment a local command sees — ceo

ceo's `host-exec` copy passes `env: process.env` to `execSync`. Its comment says Bun runs the child with the environment the process started with, so a variable an instance file sets afterwards (`INCUS_CONF`) never reached the command. Five ceo modules run through it.

### Part of a file — foundry (frozen), claude-mitm-proxy

foundry's `claude-settings` and claude-mitm-proxy's `edit_json` share four rules: read the document, change only owned entries and write the rest back; refuse an unparseable file; name owned entries so they can be removed; keep what another writer set. claude-mitm-proxy owns entries a level down (`env.<KEY>`), merges `NO_PROXY` as a union, and writes through a temporary file and a rename; foundry owned `hooks` entries but replaced other declared keys whole and wrote in place. As of 2026-10-19 they collided in one `~/.claude/settings.json` on ryzen-9, where foundry's next apply would delete claude-mitm-proxy's keys.

### The running process — foundry (frozen)

The file converged and the process reading it did not. `prometheus-reload` reloads a bind-mounted config through the API and checks Prometheus's last-reload gauge; `github-runner` compares a Listener's `/proc/<pid>/environ` and restarts it once idle; a `RemainAfterExit` oneshot importing a changed `host-file` script was not rerun. cedarpad's guest bridge, the second consumer in the last run, is gone from its checkout.

### A sandbox as a second deploy target — cedarpad

`deploy-sandbox.sh` (193 lines) is a hand-written converge outside zbc: build an image from `git archive` of a ref, create the sandbox or replace its image after a shape check, set the egress allow-list and remove entries no longer listed, then check the shape again. The bearer the sandbox stores at create is also a Worker secret in `production/canvas.ts`, with no edge between the two. Nobody tried a module.

### One consumer each — foundry (frozen)

| Module | Converges | On main |
|---|---|---|
| `github-runner` (8 instances) | runners in an incus guest, with memory and job-hook drop-ins | nothing |
| `apt-packages` (4 instances) | Debian packages on the apply host, read back from dpkg | `apt-get` only inside a provision script (`provision-core/index.ts:61-66`) |
| `git-worktree` (none since 2026-09-09) | a permanent worktree, created once | nothing |

## What it takes upstream

1. **Files and a service over ssh.** `remote-provision` pipes one script to `ssh … bash -s` (`remote-provision/index.ts:146-158`), as `root` by default (`:69`), with packages only through `apt-get` and no file or binary field (`:66-78`). It reruns the whole script when the digest moves (`:123`), so it cannot keep state the host has since changed. `systemd-unit` and `host-file` write only on the applying machine (`systemd-unit/index.ts:28-31,44`; `host-file/index.ts:6,31-40`). Missing: a file or artifact delivery, a non-root target, a unit written on the far side, and a launchd counterpart (no `launchd|launchctl|LaunchAgent` under `packages/cli/templates/infra/`). Nothing on main covers nftables.
2. **`localCheck`** on `remote-provision`: one optional key and a call before the marker read (`remote-provision/index.ts:85-98` has neither). Open: whether a pre-flight belongs to this module or to every instance ([engine-apply-scope](./engine-apply-scope.md)).
3. **`host-exec` passing `env`**: `execSync` gets no `env` (`host-exec/index.ts:109-118`). Open: the Bun behaviour is unverified here.
4. **Part of a document.** `host-file` rewrites the whole file in place when the bytes differ (`host-file/index.ts:31-40`) and nothing merges entries. A sibling or mode on the four rules, with an atomic write. Open: removing a key no longer declared.
5. **The running process.** `systemd-unit` restarts only when its own unit text changed, else starts (`systemd-unit/index.ts:34,58-59`), and `docker-compose-stack` runs `up -d` (`docker-compose-stack/index.ts:18-28`). `host-file` and the plugin catalog say `changed` exists so an importer can restart (`host-file/index.ts:8-10`; `plugin/skills/zbc/modules.md:66`), but neither module reads its context (`systemd-unit/index.ts:27`, `docker-compose-stack/index.ts:18`), so an imported change restarts nothing.
6. **cedarpad's sandbox**: no module exists, and the tool is one only Zabaca runs.
7. **`github-runner`, `apt-packages`, `git-worktree`**: new modules from foundry's shapes; foundry kept them out of zbc-core on purpose. A deregistering `destroy` is [engine-undeclared-state](./engine-undeclared-state.md)'s.

The installers' credentials come from a root `secrets.yaml` no module reads ([cli-gaps](./cli-gaps.md)).

## Evidence

Main is `a38b837`; module paths are under `packages/cli/templates/infra/modules/`, `plugin/` under `packages/cli/`. Consumer paths are under `.consumer-survey/repos/<id>/`.

- **ceo** (`88a55e3`; copy mode; paths under `packages/infra/`). All declared, applied by hand: CI applies four `cloudflare` instances only (`.github/workflows/production.yml:113,137,162,186`).
  - Host configuration as shell: `environments/ryzen-9-host/host-{firewall,hardening,household,household-forward,incus,readers}.ts` (`host-incus.ts:16-19`); `files/*.sh` (nine scripts, 392 lines); file delivery `lib/render.ts:20-29` and `lib/preamble.sh:12`; ssh as root from one machine, `lib/render.ts:31-32`.
  - `localCheck` (divergent, base equals main HEAD): `modules/remote-provision/index.ts:23-25,68-76,92,101`; instance `environments/mailhost/mail-host.ts:64-66`.
  - `host-exec` (divergent): `modules/host-exec/index.ts:117-120`; `environments/ryzen-9/vm.ts:10`.
- **claude-mitm-proxy** (`83a56a7`): `docs/adr/0005-a-proxy-host-gets-a-compiled-binary-over-ssh.md:3,8-10,18,32-33`; `scripts/install-proxy.sh:103,108,112,118`; transports and `remote_put`, `scripts/lib.sh:20-47`; launchd and systemd user services, `scripts/remote/lib.sh:23-28,48,73-77,80-104`; the kept token, `scripts/remote/proxy-setup.sh:62-67`; `edit_json`, `scripts/remote/lib.sh:148-180`; `NO_PROXY` union and owned keys, `scripts/remote/client-setup.sh:45-50,297,385-387`. Not observable here: any host, or foundry's side of the revert. Dropped since the last run: its compose stack over ssh and its terminal installer, both gone from the checkout.
- **cedarpad** (`aa55fa6`): `packages/canvas/scripts/deploy-sandbox.sh:8-17,74-90,117-118,139-170`; `packages/canvas/sandbox/workspace.env`; `packages/canvas/wrangler.jsonc:52`; `packages/infra/environments/production/canvas.ts:69-77`. Its `workspace` environment, four `vm-provision` instances and `deploy-vm.sh`, cited in the last run, are gone.
- **foundry** (frozen at 2026-10-19; carried unchanged from that run; paths under `packages/infra/`):
  - `claude-settings` (2026-08-07, `d2189c0e`): `modules/claude-settings/index.ts:20-25,89-180,207-227`; `environments/ryzen-9/claude-code-settings.ts:65-68,84-93`; ADR-0018:36-39; `enabledPlugins` left undeclared, `CLAUDE.md:535-545`.
  - `prometheus-reload` (2026-08-18, `18977b8f`): `modules/prometheus-reload/index.ts:6-41,112-132,153-204`; `environments/ryzen-9/monitoring-reload.ts:18-25`.
  - `github-runner` (2026-07-31, `78386ae1`; guest mode 2026-08-03, `5f1385ef`; environment check 2026-08-22, `27a1f77f`): `modules/github-runner/index.ts:8-36`, `.runner` match `:63-73`, token on argv `:111,127` against the comment at `:378-379`, drop-ins `:151-360` (idle guard `:194-205`, environ check `:329-354`), config and output `:512-541`, `ctx.secrets` `:543-544`. The eight `environments/ryzen-9/gh-runner-*.ts` declare runners for seven Zabaca repos and one other organisation's.
  - `hardening`: `environments/ryzen-9/hardening.ts:1-2,7,19-22,28`; `hardening-script.ts:30-31`; ADR-0006:7.
  - `apt-packages` (2026-08-15, `006b4b19`): `modules/apt-packages/index.ts:5-131`, config and outputs `:78-93`; instances `incus-packages.ts`, `tmux.ts`, `rclone.ts` and `cloudflared.ts:16-26`.
  - `git-worktree` (2026-08-06, `6f1ebaa1`): `modules/git-worktree/index.ts:5-24,47-111,163-213`; instances removed in `4d50a4d8` (ADR-0029:24-28).
  - 41 files under `environments/ryzen-9/` instantiated a host-family built-in. The bar: ADR-0028:1 and `CLAUDE.md:197-200`.
  - ryzen-9, read live in that run (key names only): `~/.claude/settings.json`'s `env` held one foundry key and five of claude-mitm-proxy's.
- **main, absences:** no match for `launchd|launchctl|LaunchAgent`, `nftables`, `prometheus|/-/reload|last_reload` or `dpkg` under `packages/cli/templates/infra/`, nor for `actions-runner|registration-token|svc\.sh|Runner\.Worker` under `packages/cli/templates/` or `packages/cli/src/`; `localCheck` appears nowhere on main.
- Linked, not counted: varnick-app's `install-peer.sh` converges a systemd user unit ([tailscale](./tailscale.md)); ceo's `provision-core` helpers ([talos-kubernetes](./talos-kubernetes.md)).
