# An update finishes or changes nothing, takes only what is provably ours, and moves the CLI pin

**Status:** accepted. Changes the copy-mode rule that `zbc update` adds nothing the project did not ask for: a library a refreshed module imports is now added.

## What was wrong

`zbc update` was run on copies of the projects that use zbc. Some runs ended with a tree half merged, some with instances that could no longer load, one stopped for a key the project had typed into the engine because its own type lacked it, and most said what they had done in lines nobody could act on. Separately, a project that named no CLI version ran whatever npm served that day, so a release reached its unattended deploys by itself, ahead of the engine it vendored.

## The decision

**One run, one report, all or nothing.** The update needs a clean tree, so a failure resets to where it began, including any commit it made on the way. A reset erases what git was told not to see, so the update does not start over a changed file marked assume-unchanged or skip-worktree, nor in the middle of a merge, rebase or other git operation. A run that is killed cannot reset; it leaves a note in the git directory, and the next run prints a way back that stashes rather than discards. The report says what changed, what was kept because the project wrote or edited it, what is left to do by hand, and the changelog entries after the version the project was on. Every environment is then loaded with `zbc list <env> --check`, so what cannot load is said by the update and not by the next apply.

**Only what is provably ours is replaced.** In a subtree, a conflicted file is replaced when it is byte for byte a file zbc-core has published at that path (a project that copied one file of a later release early); a formatted or commented copy is not, and the merge is undone with the command to do it by hand. In copy mode the existing fingerprints decide, and the one addition is the engine's `config.ts`: an edit that only declares keys the new type declares the same way is replaced.

**The subtree link is rebuilt, not replaced.** `git subtree pull` needs the squash commit it made, and a squash-merged pull request drops it. The update writes that commit again, from the trailers left in the history or the stamp, merged in without changing a file, and then pulls as before. A merge of our own in place of `git subtree` would leave a project unable to use `git subtree` itself.

**The pin moves with the engine, forward only.** `zbc init` names its own version in `package.json` and in every workflow call. `zbc update` moves to its version the exact pins in `package.json`, and the `bunx`, `bun x`, `npx` and `dlx` calls in workflows and local actions that name no version, an exact one or `latest` (a call to `zbc update` is left floating). It never moves a pin back, writes through a symbolic link, or touches a workflow that may be another zbc project's. Those, ranges, and the CLI named in scripts or source are reported and left: rewriting arbitrary code on a pattern is not ours to do. A CLI older than the engine, and a ref older than the last one pulled, are refused unless a ref is named. Every command the update prints for later names its version, since the bare one runs whatever the project pins.

**What is replaced is named.** A refresh cannot tell a comment the project rewrote, or a file it put back to an older release, from a stale copy of ours. The report names every copied file it wrote, and says which of them a commit changed since the last vendoring.

## Consequences

- A project takes a release by running `bunx @zabaca/zbc@latest update` and committing the result. Until it does, its pinned deploys stay where they are, which is the point, and also means a fix does not arrive unasked.
- A bare `bunx @zabaca/zbc update` in a pinned project runs the pinned CLI and changes nothing; the report and the docs name `@latest`.
- A release that changes behaviour has to have its CHANGELOG entry, since the report is where a project reads it.
