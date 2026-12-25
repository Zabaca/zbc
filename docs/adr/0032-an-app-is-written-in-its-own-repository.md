# An app that projects pull is written in its own repository

[ADR-0020](./0020-an-app-too-large-to-copy-is-a-subtree-of-its-own-public-copy.md) kept a vendored app in this repository and split its folder out to a public copy on every merge. That tied each app to zbc: a change to it was a pull request here, under this repository's checks, and its release waited on a merge here.

Decided: an app that projects pull is written, tested and versioned in its own repository, and zbc knows only its name, its repository's address and the folder it lands in. The rest is the app's own manifest (`zbc-app.json`), read from the pulled copy. The apps are [`space`](https://github.com/Zabaca/space) and [`walgit`](https://github.com/Zabaca/walgit). Each of zbc and the apps can be changed and released without the others.

This replaces the part of ADR-0020 that kept the app here. The rest of it stands: the pull, the update, the versions and what a consumer may change.

## Considered Options

- **Keep writing the app here and split it out.** A module change and the app's use of it are reviewed in one place. Every other change to the app pays for that. Rejected.

## Consequences

- A change to an app that is meant for every consumer is a pull request against the app's repository.
- A module change an app depends on is reviewed apart from the app's use of it. `worker-install-shape.test.ts` in the modules holds the shape the space's kit needs.
- This repository consumes walgit as anyone else does: `packages/walgit` is a pulled copy, which it deploys from, and `zbc update walgit` moves it. A pull request that carries a pull is merged, never squashed or rebased, because the next update needs the history the pull made.
- walgit's decisions moved with it. Their numbers (0007 to 0012, 0018, 0021, 0022, 0026 and 0031) are not used again here.
