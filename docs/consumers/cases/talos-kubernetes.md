# talos-kubernetes: new

**Consumers:** ceo  ·  **Deployed in production by:** ceo, applied by hand and by name, never by CI. It declares 91 instances in one environment, `ryzen-9` (`kube-apply` 88, `talos` 3)

One consumer, one implementation. Since the last run `kube-apply` doubled (41 to 88 instances) and `talos` shrank from nine nodes to three, one of them a rented server off the box. The environment holds 98 instance files in all: these 91, four `talos-check` ([engine-apply-scope](./engine-apply-scope.md)), two guests ([incus](./incus.md)) and the server itself ([single-consumer-modules](./single-consumer-modules.md)).

## What they needed

A Kubernetes cluster run from instance files: the machine layer of each Talos node (its config, bootstrap and version), and what runs in the cluster (manifests, Secrets fed from `secrets.yaml`, and removal of what is no longer declared). Both tools take a credential as a file, so both needed a way to hand one over without it reaching argv, a log or an error message.

## The interface, from 1 implementation

### The machine layer: `talos` (1144 lines)

Config: `role` (`controlplane` or `worker`), the node's address and `endpoint`, `version`, `kubernetesVersion`, an image as `schematic` or `installer { image, extensions }`, `patches[{ file, controlPlane }]`, `secretsEntry` (default `TALOS_SECRETS`), `reach`, `maintenance.lend`, `postBootstrap`, and new this run `joinsEtcd`, `encryption` (`nodeID`, `tpm`, or `{ off: why }`), `rebootGuard` and `bootOnlyVolumes`. Outputs `cluster`, `node`, `version`, `applied`, `bootstrapped`, `firstBoot`. No `destroy`.

- The machine config is generated on every apply from the patches and one secrets bundle, with all three versions passed explicitly, and every command first refuses unless the `talosctl` client is the declared Talos version: the client's default would otherwise roll the node's Kubernetes silently.
- `apply` never reboots a node. It is a heavy user of actions (ADR-0017), seven of them: `upgrade`, `adopt-install-image`, `become-control-plane`, `apply-staged` and `apply-with-reboot`, all irreversible, and `plan` (read only) and `post-bootstrap`.
- One declaration bootstraps etcd; every other control plane says `joinsEtcd`, so it waits to become a member and never starts a second, empty cluster.
- `reach` is a command the module runs once when the API does not answer (an ssh tunnel); `maintenance.lend` lends a local port for a first boot. Both name scripts in the environment, so those scripts are inputs to the instances.

### The workloads: `kube-apply` (681 lines)

Config: `instance`, `manifests`, `secrets[{ name, namespace, keys, plain }]`, `customKinds[{ group, kind, resource }]`, `guards`, `whileJobsRun`, `partial`, `retain`, `reach`. Outputs `objects`, `pruned`. `destroy` prunes everything the instance owns. The kubeconfig is one entry in `secrets.yaml`, read with `ctx.secret`.

- **Apply and prune.** `kubectl apply --server-side`, each object labelled with its instance. The module prunes by that label itself, because `kubectl apply --prune` refuses server-side apply. It only reaches a fixed list of kinds plus the custom kinds an instance names; any other kind is refused, since it would be labelled and never removed.
- **Never deleted:** a Namespace, a PersistentVolumeClaim, a PersistentVolume or a CustomResourceDefinition, and any object named under the module's own `retain`, which is per object where main's `retain` is per instance.
- **No takeover.** An object that exists without this instance's label is refused by name before anything is applied.
- **Secrets** reach `kubectl` on stdin; a Secret is never in `manifests`.
- **Guards** are conditions on the cluster read before anything is applied: an object `absent`, or `present` with a value at a jsonpath, each with the sentence to print (`say`); `passIfAbsent` and `unless` are new. `whileJobsRun` refuses while a Job in a namespace has an active pod. They say what a declaration cannot: that the cluster is in the state the declaration assumes.
- **Partial**, new: an instance may declare only some fields of an object something else owns, applied with `--validate=false`.
- Deleting an instance file leaves its objects behind, so an instance is emptied and applied, or destroyed, first.

### A credential as a file: `private-files` (library, 90 lines)

`withPrivateFiles` writes files mode 600 into a fresh directory of mode 700 and removes it when the body returns or throws and on SIGINT and SIGTERM. `sensitiveForms`, `yamlLeaves` and `scrub` list every form a credential could take and remove them from a tool's output before it is shown. Used by `kube-apply` (the kubeconfig) and `talos` (the secrets bundle and the generated config).

### Around the modules: scripts

About 215 entries under the environment's `scripts/` (92 in the last run). Most are what the instances name (`reach`, the port lending, workload definitions) or read-only checks. Outside zbc altogether: image build and prune through an in-cluster builder (406 and 768 lines), and backup and restore.

## What it takes upstream

Nothing on main targets Kubernetes: `git grep -i -E 'kubectl|talosctl|kubeconfig'` over `packages/cli/templates/infra` and `packages/cli/src` is empty.

1. **`kube-apply`**, a new module, with `private-files` as its library (`kind: "library"`, ADR-0015). Open: whether `guards` belong to this module or are the assert-only edge [engine-apply-scope](./engine-apply-scope.md) carries; whether per-object `retain` should share a name with the engine's per-instance one; and the fixed list of prunable kinds, which each new workload has to extend.
2. **`talos`**, a new module. It needs a VM `vm` cannot make ([incus](./incus.md)).
3. **A credential handed to a child process as a file.** `private-files` is ceo's answer; the need, with main's own ad hoc copies, is [engine-credential-lifecycle](./engine-credential-lifecycle.md)'s.
4. **Image build, prune and backup** have no module shape yet; nobody tried one.

Open for all of it: the environment is applied one instance at a time by name, never whole. A whole apply would redeploy every workload from the checkout. That, and `kubectl diff` run by hand because zbc has no dry run, are [engine-apply-scope](./engine-apply-scope.md)'s.

## Closed since the last run

- **`SHA256_HEX` and `sleep` exported by `provision-core`** (`provision-core/index.ts:16,19`): #244. ceo dropped its fork.
- **`host-exec` passing the environment, and `vm`'s exports**: #244, both taken ([incus](./incus.md)).

## Evidence

Main is `d450030`; bare `<module>/index.ts` is under `packages/cli/templates/infra/modules/`. ceo is at `2ece5ca`, paths under `.consumer-survey/repos/ceo/packages/infra/`. All novel; that it is applied is from the dated records in `environments/ryzen-9/README.md`, and nothing was read live.

- `modules/talos/index.ts:8-31` (what it declares; the client-version refusal at `:25-29`), `:33-51` (a worker), `:53-58` (`joinsEtcd`), `:60-83` (the installer image), `:192-262` (config: `joinsEtcd` `:196`, `encryption` `:229`, `rebootGuard` `:235`, `bootOnlyVolumes` `:241`), `:591` (`withPrivateFiles`), `:1077-1088` (outputs), `:1089-1143` (apply and the seven actions). Three instances: `environments/ryzen-9/talos.ts`, `mac-talos.ts`, `ovh-1-talos.ts`.
- `modules/kube-apply/index.ts:7-22` (the three jobs), `:24-54` (what an instance may declare), `:56-69` (guards, `whileJobsRun`), `:71-75` (retain), `:77-81` (partial), `:83-88` (no takeover), `:90-104` (prune, and removing an instance), `:106-113` (controllers that copy labels), `:137-183` (kinds), `:251-272` (the guard's fields), `:276-292` (config), `:610-615` (outputs), `:617-622` (`ctx.secret`), `:674-680` (`destroy`). 88 instances under `environments/ryzen-9/`, for example `telegram.ts`, `monitoring.ts`, `backup.ts`; `coredns-spread.ts` uses `partial`.
- `modules/private-files/index.ts:5-14,21-25,53,68,86`.
- Scripts: `environments/ryzen-9/scripts/reach.ts:4-6`, `lend-maintenance-port.sh:2-5`, `image-build.ts`, `image-prune.ts`, `backup.sh:2-6`, `backup-restore.ts:1-5`. Applied one by name: `environments/ryzen-9/README.md:141-145`.
- Not applied by CI: `.github/workflows/production.yml:138,167,197,226,256` apply five `production` instances and nothing else.
