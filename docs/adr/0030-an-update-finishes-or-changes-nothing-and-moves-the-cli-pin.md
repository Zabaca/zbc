# An update finishes or changes nothing, takes only what is provably ours, and moves the CLI pin

**Status:** accepted. Changes the copy-mode rule that `zbc update` adds nothing the project did not ask for: a library a refreshed module imports is now added.

## What was wrong

`zbc update` was run on copies of the projects that use zbc. Some runs ended with a tree half merged, some with instances that could no longer load, one stopped for a key the project had typed into the engine because its own type lacked it, and most said what they had done in lines nobody could act on. Separately, a project that named no CLI version ran whatever npm served that day, so a release reached its unattended deploys by itself, ahead of the engine it vendored.

## The decision

**One run, one report, all or nothing.** The update needs a clean tree, so a failure resets to where it began, including any commit it made on the way. The report says what changed, what was kept because the project wrote or edited it, what is left to do by hand, and the changelog entries after the version the project was on. Every environment is then loaded with `zbc list <env> --check`, so what cannot load is said by the update and not by the next apply.

**Only what is provably ours is replaced.** In a subtree, a conflicted file is replaced when it is byte for byte a file zbc-core has published at that path (a project that copied one file of a later release early); a formatted or commented copy is not, and the merge is undone with the command to do it by hand. In copy mode the existing fingerprints decide, and the one addition is the engine's `config.ts`: an edit that only declares keys the new type declares the same way is replaced.

**The subtree link is rebuilt, not replaced.** `git subtree pull` needs the squash commit it made, and a squash-merged pull request drops it. The update writes that commit again, from the trailers left in the history or the stamp, merged in without changing a file, and then pulls as before. A merge of our own in place of `git subtree` would leave a project unable to use `git subtree` itself.

**The pin moves with the engine.** `zbc init` names its own version in `package.json` and in every workflow call. `zbc update` rewrites exact pins and workflow calls, unpinned ones included, to its version. Another version named in a script or a source file is reported and left: rewriting arbitrary code on a pattern is not ours to do. A CLI older than the engine is refused unless a ref is named.

## Consequences

- A project takes a release by running `bunx @zabaca/zbc@latest update` and committing the result. Until it does, its pinned deploys stay where they are, which is the point, and also means a fix does not arrive unasked.
- A bare `bunx @zabaca/zbc update` in a pinned project runs the pinned CLI and changes nothing; the report and the docs name `@latest`.
- A release that changes behaviour has to have its CHANGELOG entry, since the report is where a project reads it.
