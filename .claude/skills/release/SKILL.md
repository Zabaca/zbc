---
name: release
description: How a zbc release is made (raise a version on main), and what to do when a release run fails. Use when someone asks for a release, what version a change is in, whether something reached npm, or why npm, zbc-core and this repository differ.
user-invocable: true
---

A release is one change on main: a raised `version`. A release needs the
owner's yes: an agent raises one only where its ticket says the owner gave it.

## Make one

1. Pick the version from what it carries: patch for fixes, minor for a new
   command, module or flag, major for a break. `git log
   zbc-cli-v<current>..origin/main -- packages/cli` lists it, and so does the
   notice on the last `release` run.
2. Raise `version` in `packages/cli/package.json` (`@zabaca/zbc`) or
   `packages/agent/package.json` (`@zabaca/agent`).
3. For `@zabaca/zbc`, add its `packages/cli/CHANGELOG.md` section when a
   consumer must read something before upgrading; that file's header sets the
   bar. Say what changed, what breaks and what to do. An additive release has no
   section.
4. Put it on main. Nothing else is run: `.github/workflows/publish-npm.yml`
   does the rest, and its header says what and in what order.

Done when the `release` run is green and `npm view <package> version` shows the
new one. npm holds a new version as "Validating" for a while after accepting it,
and `npm view` does not show it then.

## A run that failed

Read the failed job, fix the cause, then "Re-run failed jobs" (`gh run rerun
<id> --failed`) or push the fix: the next run does whatever tag or upload is
still missing. It does not do a website that failed (below).

- A failed test: nothing was tagged. The fix goes to main and its run releases.
- After the release tag exists, every part is built from the tagged commit. A
  fault in the package itself therefore needs a new version; a fault in the
  workflow is fixed on main.
- A warning that npm already holds the version: it took the upload earlier. If
  the version never appears, look at the versions tab on npmjs.com.
- The website failed after npm took the version: re-run the failed job, or
  `gh workflow run production.yml -f instances=landing`.

## A change to the release itself

Never publish a version to test something. Run it dry from your branch:

```sh
gh workflow run publish-npm.yml --ref <branch> -f dry_run=true
```

It does everything but the last upload, tag and deploy. The same dispatch
without `dry_run` shows what a version that did not move does: nothing.

## Why the two old failures do not come back

- A change landed with no version and never reached npm, and nothing said so:
  every `release` run now names the commits no version holds.
- The zbc-core split was pushed with no tag naming it: zbc-core's `main` and the
  version's tag now go in one atomic push, made only for a new version.

## npm

Publishing is CI's alone, by trusted publishing: there is no token, and no
publish from a machine. A local `bun publish` stages a version that never
commits and npm then refuses it from every credential (`409 Cannot publish over
previously staged version`; 0.16.2 and 0.16.3 are burned that way).

## Deploying anything else

A release dispatches production for `landing`, and `--only` applies what an
instance imports: the run also converges zabaca.com's DNS (`zabaca-zone`, with
`zabaca-dns-token`) from main's head. A DNS edit merged and not yet applied goes
live with the release. The rest of production is a dispatch by hand, on the
owner's word:

```sh
bun scripts/affected-instances.ts production $(git diff --name-only <from>..origin/main)
gh workflow run production.yml -f instances=<what it printed>
```
