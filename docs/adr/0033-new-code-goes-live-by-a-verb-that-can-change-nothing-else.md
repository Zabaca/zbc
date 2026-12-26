# New code goes live by a verb that can change nothing else

**Status:** accepted. Adds `zbc deploy`, `zbc live` and `zbc back` beside `apply`. What an apply converges does not change; it now also writes the commit down.

## What was wrong

`zbc apply <env> --only <instance>` was the only way to put an app's new code live. It also applies everything the instance imports (a DNS zone and the token it is written with), opens the environment's secrets, uploads the Worker's secrets again and sets its routes and crons. Nothing wrote down which commit was live. Cloudflare keeps the versions of a Worker and switches between them without a build, and zbc did not use that.

## The decision

**`zbc apply` is for infrastructure and for an app's first deploy. New code goes live by `zbc deploy <env> <app>`.** A command and not a flag of `apply`, for the reason `plan` is one ([ADR-0029](./0029-a-plan-is-a-verb-that-cannot-write.md)): an older CLI refuses a command it does not know, but passes over a flag and would apply everything.

A module says it can do this with `app: { deploy, live, back }`. The cloudflare module builds, uploads a version that serves nobody (`wrangler versions upload`, tagged with the commit), compares it with the live one, and switches by one `POST …/deployments`. Not `wrangler versions deploy`, which also writes the config's logging settings.

**What it may not touch:** secrets, routes, custom domains, crons, logging settings, any resource, any import. It opens no secrets file, asks no Key Broker and applies no import; its context's `secret` and `output` throw. The one key is `CLOUDFLARE_API_TOKEN` from the environment, and the build command does not get it, nor the other keys, so a migration inside a build fails with nothing live changed.

**How it sees that something is missing:** the uploaded version's bindings (by type, name and target), plain vars (by value), secrets (by name, those in `workerSecrets` must be there), compatibility date and flags, the crons the wrangler config declares against those set at Cloudflare, and how the static files are served (below), are compared with the live version's. What zbc sets itself (`deployIdVar`) does not count. Any difference stops it before the switch, names what differs and never a value, and points at `zbc apply`. A config that declares no crons leaves them alone, as wrangler does.

**How the static files are served** is every option of the config's `assets` block but `directory` and `binding`: `html_handling`, `not_found_handling`, `run_worker_first` and any other. The files are the app's and never stop a deploy. Cloudflare's answer about a version does not say these options, so `apply` and `deploy` write a fingerprint of each in the version's message (`zbc apply [assets n=…]`), and `deploy` compares the live version's with what it is about to upload. What differs is named. A live version with nothing written down (applied by an older module, or uploaded by something else) cannot be compared: `deploy` says in one line that it cannot tell, goes on, and writes them down for the next time. `zbc back` does not compare them.

**`zbc live`** reads the deployments and the versions' tags. "The one before" is the version that was live before the live one first went live, so after a switch back it is not the one that was left. Cloudflare lists ten deployments; further back is not known. A version with no commit written down is said to have none.

## What a version does not carry, so is not compared

Routes, queue consumers and logging settings belong to the Worker, not to a version. A change to them is left for `zbc apply`, and `deploy` says nothing about it. A secret's value cannot be read: wrangler keeps the secrets of the latest version uploaded, so a secret changed on a version that was never switched to goes live unseen.

## A build made apart

`zbc deploy --built` puts live what an earlier step built and runs no build, so that the step which builds needs no key and the step which holds the key runs nothing the app brings. It stops with nothing uploaded where the assets folder the wrangler config names is missing or empty, and where that config has a `build.command` of its own, which the upload would run. All else is as without it.

## Going back

**`zbc back <env> <app>`** switches to the version `zbc live` names as the one before, with the one call `deploy` switches with, and builds and uploads nothing. Going back is for code alone, so it makes `deploy`'s comparison of the two versions and changes nothing where they are tied differently. Crons are not a version's and are not compared. Cloudflare refuses the switch where a secret changed in between (code 10220); it is said and never forced. With `--from <commit>` it goes back only while that commit is live, and otherwise says what is and succeeds, so that a request made late undoes nothing newer. `deployCheck` is not run.

Run again it does not return to the version that was left: the one before is counted from when the live one first went live. A switch by `zbc back` returns only to a version that was live, so where the oldest listed deployment of the live one is such a switch, its first time has fallen off Cloudflare's list of ten, and there is no earlier one to name.

## What it does not do

A Worker with containers is refused: an upload of a version neither builds nor rolls them.
