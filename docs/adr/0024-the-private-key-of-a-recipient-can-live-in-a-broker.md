# The private key of a recipient can live in a broker, and the CLI asks it for the data key

**Status:** accepted. Extends [ADR-0003](./0003-secret-request-relay.md) (the first permanent Worker a project deploys for its own secrets) and constrains [ADR-0023](./0023-a-credential-shown-once-is-stored-by-an-action.md) (how a secret is written).

A project may deploy a **Key Broker** (`zbc add key-broker`) and name it in `zbc.config.ts`. The broker generates age keys inside a Durable Object and returns none of them. The CLI, to open a `secrets.yaml`, sends the broker the file's age-encrypted data keys and receives the data key, having proved who is asking: a person by a Cloudflare Access sign-in, a GitHub Actions run by the OIDC token GitHub mints for it. No age private key is on the machine.

## What was wrong

Every secret a project has is encrypted to a list of age recipients, and the private half of each is a file: `keys.txt` on a laptop, `SOPS_AGE_KEY` in a repository's Actions secrets. Those are the only long-lived credentials zbc requires that it does nothing to protect. A copied key file opens every secrets file, in every revision git keeps, with no record that it did, and stops working only when every file is re-encrypted without it.

The stored secret that follows from it is the one that matters most: the root Cloudflare token, which can mint any other.

sops can hand the unwrap to a cloud KMS, and that answers this. It also adds a second cloud provider to a stack that otherwise runs on one, and sops has no extension point for a provider it does not ship. Cloudflare has no KMS.

## The decision

- **The broker unwraps; it does not serve keys.** `POST /unwrap` takes a file's `sops.age` list, each recipient beside the copy of the data key encrypted to it, and returns the 32-byte data key. The key that opens a file is looked up by its recipient and none is tried; the caller's rule is checked against the key so selected. A key's name is the broker's label for it (what a rule grants, what the log records), is taken once, and appears in no consumer's repository. Anything else encrypted to one of its recipients is refused, so the broker is not a general way to read mail addressed to it.
- **Keys are named, made inside, and never returned.** `POST /keys` creates a key if the name is free and answers with the recipient. A project that gives each environment its own key can write a rule that admits a pull request's run to preview and not to production, which `SOPS_AGE_KEY` as a repository secret never could.
- **The Worker verifies every caller's token itself**, whatever stands in front of it. A person is an Access assertion with an address, for the application the Worker was deployed with. A service token is refused as a person: it is a stored secret standing in for one. A run is a GitHub OIDC token for the broker's audience whose claims match a declared rule, and a rule that pins no repository or owner is refused when the Worker starts, because GitHub signs for every repository with the same key.
- **The broker's address is in `zbc.config.ts`**, not an instance output. Reading an output takes an apply, and an apply needs the secrets the broker is being asked to open.
- **An age key named in the environment wins.** `SOPS_AGE_KEY`, `SOPS_AGE_KEY_FILE` or `SOPS_AGE_KEY_CMD` set means the file is opened locally and the broker is not asked. This is the way round a broker that is down, and how a project moves over one job at a time. A key that is merely present in the default `keys.txt` does not count. The one exception is `zbc secret open <file>` (see the second amendment), which has no project to say it is a broker project and so tries every key on the machine, `keys.txt` included, before asking the broker.
- **Writes go through `sops -e`, whole.** `sops set` and `sops <file>` open the file with a private key the machine no longer has. Encrypting needs only recipients, so with a broker the CLI reads through it, merges, and encrypts the whole document on stdin: an encrypted file to the recipients and with the settings it has, never by a rule of `.sops.yaml`, which would let a config elsewhere change its keys or leave its values plain; a new file by the rule `.sops.yaml` has for it. This covers `zbc secret request`, `zbc secret edit` and `ctx.storeSecret`.
- **Decryption with a data key is the CLI's own code.** `sops-age` takes an age identity and nothing less, so the per-value AES-GCM step is done here with the same rules: the value's key path as additional data, sops' type suffix honoured.

## What was rejected

**Handing the age key to an authenticated caller** (the broker as the command behind `SOPS_AGE_KEY_CMD`). It makes every sops command work unchanged, and the key is then on the machine again, for as long as that machine cares to keep it.

**An age plugin, or a Vault-transit lookalike**, so the `sops` binary itself could unwrap through the broker. Either is a second program to ship and keep in step, to preserve a workflow (`sops <file>` by hand) that `zbc secret edit` already replaces.

**A cloud KMS.** It works today for anyone who wants it, by putting a KMS recipient in `.sops.yaml` and teaching the engine to call it. It is not the default because it makes a second provider a requirement of having secrets at all.

**Cloudflare Secrets Store for the keys.** A value in it is read only through a Worker binding, so a Worker is in the path either way, and somebody would have to have seen the key to put it there. A key generated in the Durable Object has been seen by no one.

**A separate Cloudflare account as a requirement.** See the first consequence. It is the right answer for some projects and is one line in the guide, not something the template can impose.

## Consequences

- **The Cloudflare account is the trust boundary.** Whoever can deploy a Worker over the broker can read its storage. That is anyone with the dashboard, and any token with Workers Scripts write on the account, and a token limited to one Worker (since September 2026) too: Cloudflare refuses it the other Worker's code and settings, but that limit guards against mistakes and is no wall against whoever holds the token; in a project that keeps a root token in `secrets.yaml`, it is also whoever holds a key that opens that file. The broker removes the key file and the CI secret. It does not put the keys beyond the account they live in.
- **A file's data key outlives a revoked sign-in.** Whoever unwrapped a file can open that revision for good. A broker-mode write issues a new data key as a side effect, and the secrets themselves still need rotating.
- **The broker is in the path of every apply, including its own.** A project keeps one age recipient offline and names it in the environment when the broker cannot answer. That recipient is also the only backup of what the broker's keys protect: no route returns a key and nothing copies one. The storage's own thirty-day history can be restored to (`zbc secret broker restore`), which answers a bad write and not the loss of the Worker; the CLI warns on a file whose every recipient is a broker key.
- **A broker-mode write changes every line of the file**, not one. The diff no longer says which key changed.
- **YAML comments in a `secrets.yaml` do not survive a broker-mode write.** The document is read to values and written from them.
- **The file-level MAC is not checked** on the broker path, as it is not on the local path. Each value is authenticated with its key path, so a changed or moved value fails; a value removed whole does not.
- **A signed-in person may use every key.** Who that is, is the Access policy. Per-person keys were not needed by anything surveyed.
- **`cloudflared` is a dependency of a laptop** in a broker project: it is what holds the Access sign-in.
- **`sops updatekeys` still needs a key that opens the file**, so adding or removing a recipient is done with the offline key.

## Amendment: the broker may hold a root token

The first consequence named the case: a root token in `secrets.yaml` is the account in that file, and one account's projects each kept a copy, so replacing it meant a change in every one. The broker may now hold one Cloudflare root token as a Worker secret. `keyBroker.rootToken` names the secret it stands behind, and a run has tokens minted only when its rule says `rootToken`.

**No copy is handed out, because none can be made.** The first design had the broker return a copy of the root that expired within the hour. Cloudflare refuses it (`sub-token is not allowed to have permissions to manage other tokens`): a token made by a token never mints. So the broker makes the calls instead. It forwards the token routes of its own account and the zone lookup with the root, and nothing else.

**The modules are not changed.** A module reads the root as a secret and calls Cloudflare with it. The CLI hands it a placeholder and sends the calls that carry the placeholder to the broker, in the process the modules run in. A new context method or a base URL in the `cloudflare-api` library would have meant a vendored-engine update in every consumer before the first could move, and a consumer's own token module would have needed the same edit. The cost is that the routing is by what a request carries, not by what a module declares, and reaches only calls made in the CLI's process.

**The root is the one token not written to.** It sits in the collection the broker forwards, and rolling it answers with its new value. The broker learns the root's id from Cloudflare and refuses every write under it, and a path that is not letters, digits and dashes between slashes is not forwarded at all.

**What is minted is not judged.** A caller admitted here can mint any token, as it could holding the root. Deciding each project's policies in the broker was set aside until something needs it. What changes is that the root is at rest in one place, is in no apply's memory, and every token made or deleted is a line in the log. The root's name in the environment is still taken as the root itself, for the day the broker cannot answer.

## Amendment: `zbc secret open` reads any sops file, and the CLI has a default broker

A repository that will never use zbc (a client's, say) still has sops files whose recipients include a broker key, and a person needs to read one. `zbc secret open <file> [--extract <path>] [--broker <url>]` prints such a file, decrypted, or one value of it, in or out of a zbc project. It reads only: writing back stays with `sops` and a key, or with `zbc secret edit` in a broker project.

**Local keys first.** A file outside a project has no `zbc.config.ts` to say that its keys live in a broker, so the command tries the keys on the machine (a key named in the environment, then the default `keys.txt`) and asks the broker only when none opens the file. This is the one command where a key in `keys.txt` counts, and the reverse of the rule above for a broker project. A key named in the environment that does not open the file is an error rather than a fallback: it was a choice, and a browser sign-in is not what the person asked for.

**The broker, in order:** the `--broker` URL, else the `keyBroker` of the nearest `zbc.config.ts` above the file, else a default compiled into the CLI, `https://keys.zabaca.com`. The earlier decision that the broker's address is in `zbc.config.ts` stands for every project that has one; the default exists only for a file with none. It is Zabaca's own broker, so anyone else's project names its broker in its config or with the flag. A `zbc.config.ts` that exists but cannot be read (a fresh clone has no `node_modules` for it to import) is not guessed past: the command stops and names `--broker`, because the config may name a broker other than the default.

The sign-in, the unwrap and the log line are the same as for any other read.
