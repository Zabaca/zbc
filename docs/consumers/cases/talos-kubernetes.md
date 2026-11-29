# talos-kubernetes — new

**Consumers:** ceo  ·  **Deployed in production by:** none shown. ceo declares 50 instances in one environment, `ryzen-9` (`kube-apply` 41, `talos` 9), each applied by hand and by name; no CI applies them

One consumer, one implementation. The environment holds 68 instance files in all: these 50, nine `talos-check` ([engine-apply-scope](./engine-apply-scope.md)) and nine guests ([incus](./incus.md)).

## What they needed

A Kubernetes cluster run from instance files: the machine layer of each Talos node (its config, bootstrap and version), and what runs in the cluster (manifests, Secrets fed from `secrets.yaml`, and removal of what is no longer declared). Both tools take a credential as a file, so both needed a way to hand one over without it reaching argv, a log or an error message.

## The interface, from 1 implementation

### The machine layer — `talos` (848 lines)

Config: `role` (`controlplane` or `worker`), the node's address and `endpoint`, `version`, `kubernetesVersion`, an image as `schematic` or `installer { image, extensions }`, `patches[{ file, controlPlane }]`, `secretsEntry` (default `TALOS_SECRETS`), `reach`, `maintenance.lend`, `postBootstrap`. Outputs `cluster`, `node`, `version`, `applied`, `bootstrapped`, `firstBoot`. No `destroy`.

- The machine config is generated on every apply from the patches and one secrets bundle, with all three versions passed explicitly, and every command first refuses unless the `talosctl` client is the declared Talos version: the client's default would otherwise roll the node's Kubernetes silently.
- `apply` never reboots a node. It is a heavy user of actions (ADR-0017), four of them: `upgrade`, `adopt-install-image` and `apply-with-reboot`, all irreversible, and `post-bootstrap`.
- `reach` is a command the module runs once when the API does not answer (an ssh tunnel); `maintenance.lend` lends a local port for a first boot. Both name scripts in the environment, so those scripts are inputs to the instances.

### The workloads — `kube-apply` (645 lines)

Config: `instance`, `manifests`, `secrets[{ name, namespace, keys, plain }]`, `customKinds[{ group, kind, resource }]`, `guards`, `whileJobsRun`, `retain`, `reach`. Outputs `objects`, `pruned`. `destroy` prunes everything the instance owns. The kubeconfig is one entry in `secrets.yaml`, read with `ctx.secret`.

- **Apply and prune.** `kubectl apply --server-side`, each object labelled with its instance. The module prunes by that label itself, because `kubectl apply --prune` refuses server-side apply. It only reaches a fixed list of kinds plus the custom kinds an instance names; any other kind is refused, since it would be labelled and never removed.
- **Never deleted:** a Namespace, a PersistentVolumeClaim, a PersistentVolume or a CustomResourceDefinition, and any object named under the module's own `retain`, which is per object where main's `retain` is per instance.
- **No takeover.** An object that exists without this instance's label is refused by name before anything is applied.
- **Secrets** reach `kubectl` on stdin; a Secret is never in `manifests`.
- **Guards** are conditions on the cluster read before anything is applied: an object `absent`, or `present` with a value at a jsonpath, each with the sentence to print (`say`). `whileJobsRun` refuses while a Job in a namespace has an active pod. They say what a declaration cannot: that the cluster is in the state the declaration assumes.
- Deleting an instance file leaves its objects behind, so an instance is emptied and applied, or destroyed, first.

### A credential as a file — `private-files` (library, 90 lines)

`withPrivateFiles` writes files mode 600 into a fresh directory of mode 700 and removes it when the body returns or throws and on SIGINT and SIGTERM. `sensitiveForms`, `yamlLeaves` and `scrub` list every form a credential could take and remove them from a tool's output before it is shown. Used by `kube-apply` (the kubeconfig) and `talos` (the secrets bundle and the generated config).

### Two helpers — `provision-core` (divergent)

ceo added `SHA256_HEX` and `sleep` to its copy, shared by `talos`, `vm-image` and `qemu-vm`.

### Around the modules — scripts

92 files under the environment's `scripts/`. Most are what the instances name (`reach`, the port lending, workload definitions) or read-only checks. Outside zbc altogether: image build and prune through an in-cluster builder (409 and 759 lines), and backup and restore.

## What it takes upstream

Nothing on main targets Kubernetes: `git grep -i -E 'kubectl|talosctl|kubeconfig'` over `packages/cli/templates/infra` and `packages/cli/src` is empty.

1. **`kube-apply`**, a new module, with `private-files` as its library (`kind: "library"`, ADR-0015). Open: whether `guards` belong to this module or are the assert-only edge [engine-apply-scope](./engine-apply-scope.md) carries; whether per-object `retain` should share a name with the engine's (`src/types.ts:295`); and the fixed list of prunable kinds, which each new workload has to extend.
2. **`talos`**, a new module. It needs a VM `vm` cannot make ([incus](./incus.md)) and `host-exec` passing the environment ([host-modules](./host-modules.md)).
3. **A credential handed to a child process.** The engine redacts declared `secretOutputs` in what it prints, and says it cannot reach the stdio of a child a module spawns (`engine/secret-outputs.ts:21-24`). A secret a module reads and passes to a CLI is outside that rule, and main's modules write temporary files ad hoc (`d1/index.ts:155`; `vm/index.ts:615`). `private-files` is the one implementation of the missing piece.
4. **`SHA256_HEX` and `sleep`** in `provision-core`, which exports neither (`provision-core/index.ts:13-16`).
5. **Image build, prune and backup** have no module shape yet; nobody tried one.

Open for all of it: the environment is applied one instance at a time by name, never whole. The need behind that is [engine-apply-scope](./engine-apply-scope.md)'s, with three scheduled jobs another consumer's product declares here.

## Evidence

Main is `a38b837`; bare `<module>/index.ts` is under `packages/cli/templates/infra/modules/`, `src/types.ts` under `packages/cli/templates/infra/`, `engine/` under `packages/cli/src/`. ceo is at `88a55e3`, paths under `.consumer-survey/repos/ceo/packages/infra/`. All novel except `provision-core`; nothing was applied or read live.

- `modules/talos/index.ts:8-31` (what it declares; the client-version refusal at `:25-29`), `:33-51` (a worker), `:53-76` (the installer image), `:168-214` (config), `:419` (`withPrivateFiles`), `:804-815` (outputs), `:816-844` (apply and the four actions). Nine instances: `environments/ryzen-9/talos.ts` (importing its VM, `:20`), `ci-talos.ts`, `db-talos.ts`, `mac-talos.ts` and five more.
- `modules/kube-apply/index.ts:7-22` (the three jobs), `:24-54` (what an instance may declare), `:56-67` (guards, `whileJobsRun`), `:69-73` (retain), `:75-80` (no takeover), `:82-96` (prune, and removing an instance), `:98-105` (controllers that copy labels), `:129-140` (kinds), `:249-268` (config), `:573-576` (outputs), `:581-584` (`ctx.secret`), `:639-642` (`destroy`). 41 instances under `environments/ryzen-9/`, for example `telegram.ts` (importing the read-only check, `:29`), `monitoring.ts`, `backup.ts`.
- `modules/private-files/index.ts:5-14,21-25,53,68,86`.
- `modules/provision-core/index.ts:15-19`.
- Scripts: `environments/ryzen-9/scripts/reach.ts:4-6`, `lend-maintenance-port.sh:2-5`, `image-build.ts`, `image-prune.ts`, `backup.sh:2-6`, `backup-restore.ts:1-5`. Applied one by name: `environments/ryzen-9/README.md:128`.
- Not applied by CI: `.github/workflows/production.yml:113,137,162,186` apply four `production` instances and nothing else.
