---
name: consumer-mining
description: Mine zbc's consumer repos for what the next module should be and how the existing ones should change. Reads every registered consumer (.consumer-survey/registry.local.json and docs/consumers/registry.json), strips the copies of our own old code, and writes one case file per module: the capability someone had to build themselves, the code that proves it, and what it would take upstream. Use when deciding what to build next in packages/cli/templates/infra/modules/, when a module keeps getting worked around, or when asked what consumers need from zbc.
user-invocable: true
---

Consumers write zbc's roadmap without meaning to. Every module in a consumer's
`packages/infra/modules/` is a built-in that did not exist; every edit to a
vendored one is a built-in that did not do the job; every `wrangler` call in a
shell script is a thing `defineModule` could not express. This reads that
record and turns it into per-module cases.

**The deliverable is per module, not per repo.** Repos are where evidence
lives; nobody acts on "here is what one repo does". They act on "here is what
`cloudflare-zone` is missing, from four independent implementations".

## The mistake this exists to prevent

A copy-mode consumer's `cloudflare` is hundreds of diff-lines from ours. Almost
none of that is their idea — it is **our own module, frozen at whatever `zbc
add` copied**. Diff against `main` and every stale copy looks like a deep well
of consumer insight, and a review built on it reads our own history back to us
as feedback.

So the collector hashes each consumer module against **every historical
revision** of the template of the same name. Verbatim match at any revision →
`stale`, dropped, no case, no zbc change. On the first three repos surveyed
that alone dropped `stiqr/cloudflare` and one other copy, the two
loudest "forks" — while keeping `crux/cloudflare`, which is genuinely edited.
"Every revision" includes modules main has since deleted, and every path a
module has lived at: until 2026-10-18 the index read only what main ships
today, so one consumer's byte-identical copy of our deleted `vercel` came back `novel`.

`stale` means "nothing here we did not have"; it does not say who wrote it
first. One consumer is where zbc's CLI and module system began, two weeks before
zbc's first commit, so its "stale" `turso` and `vercel` are the originals ours
were taken from. The dates settle direction, as they do for `divergent`.

Matching is done twice: on the file, and on a **normalised** form with quote
style, trailing punctuation, indentation and blank lines stripped. A consumer
running prettier against our biome produces a file that differs on every line
and means nothing by any of it — crux's `cloudflare` scored 0.538 similarity
with zero real edits. Such a match reports `formattingOnly: true` and is still
dropped. Comments are deliberately *not* stripped: a consumer's comment is
frequently the finding: one consumer's `cloudflare` carries two production incidents in
its comment blocks.

Never diff a consumer module against `main` by hand, and never read a raw diff
as evidence of divergence without checking whether a formatter explains it.
Those are the two ways to reach a confidently wrong answer here.

## Run it

```bash
bun scripts/consumer-survey.ts            # every consumer in the registry
bun scripts/consumer-survey.ts crux        # or named ones, while iterating
```

Pull `main` first. The survey reads this checkout's history as "ours", so a
checkout behind its remote scores a consumer's newer copy of a module or an app
template as `edited`. The vendored apps (`space`, `walgit`) are written in
repositories of their own: the survey keeps a clone of each in
`.consumer-survey/apps/`, fetches it on each run and reads its `main`.

Every copy a consumer holds is reported with whether it says which revision it
came from (`sources` in each consumer's file, and `copies.unrecorded` in
`index.json`): the engine by its stamp, a pulled app by its stamp's repository,
ref and commit, an app template copied once (`zbc add key-broker`) by the
`templates` entry of the stamp, which also says where the copy landed so the
survey can read it against the template's history as it reads a pulled app. A
copy that records no source can still be read; it is only harder to tell from an
older copy of ours.

A consumer the collector cannot read keeps its last survey, marked
`fetchError`, and the run names it. Until 2026-11-29 it was dropped from the
index while the totals printed as usual, which is how two consumers left
every case they were evidence for. Carry such a consumer's findings forward as
frozen at the date of that survey, and say so wherever it is counted.

Writes to `.consumer-survey/`: `<id>.json` per consumer, plus `index.json`,
the same findings regrouped by module name, which is the shape the rest of this
works from. GitHub consumers are cloned shallow; the ones with no readable
remote are archived at HEAD, over ssh or off this machine, as the registry's
`access` says.

**This repository is public and most consumers are not**, so git ignores the
whole folder: the private registry, the evidence, the cases and the clones
exist only on the machine where they were written, and a run elsewhere starts
with nothing. Nothing from it goes into a tracked file, commit, issue or pull
request except about a consumer whose repository is public: say "one consumer".

Escape hatches are a regex over `scripts/`, `packages/infra/` and `.github/`
(and a `root` consumer's own `scripts/` and `packages/infra/`): provider CLIs
and `gh api`, plus `sops` calls matched by shape, in `.ts`/`.js`/`.mjs`/`.cjs`
(and `.mts`/`.cts`), JSON, YAML and shell. Tests and fixtures are skipped: they
quote the real scripts' commands, and a fixture's lines are a private repo's
product data in a file this repo publishes. Comments are skipped, and so is any
`.github/` line zbc's own workflows have ever had — `zbc init --ci github`
copied it there, the same rule as for modules. It is still noisy and blind to
anything elsewhere in the tree; the per-consumer agents grep the rest. Paths in
the survey are relative to the checkout, `.consumer-survey/repos/<id>/`.

Each module carries a verdict:

| Verdict | Meaning | Worth a case? |
|---|---|---|
| `current` | verbatim copy of our newest revision | no — nothing to learn, nothing to fix |
| `stale` | verbatim copy of an *older* revision of ours | no — they need an upgrade, we need nothing |
| `divergent` | our module, edited | **yes** — the edit is a patch already written against our interface |
| `novel` | no built-in of that name has ever existed | **yes** — a resource we have no module for |

## Fan out, one agent per consumer

Only for consumers whose survey has material — `divergent`, `novel`, or escape
hatches. Give each agent its own `.consumer-survey/<id>.json` and this brief:

> Read `.consumer-survey/<id>.json`. The checkout is at
> `.consumer-survey/repos/<id>/`. For each module with verdict `divergent` or
> `novel`, and for the escape hatches, report what capability the consumer
> needed and what evidence proves it. Do not propose zbc changes and do not
> compare against other consumers — you cannot see them. Report only what this
> repo shows. The collector's hatch scan covers only `scripts/`,
> `packages/infra/` and `.github/`: grep the rest of the checkout for provider
> CLI calls too.

For a `divergent` module, the agent diffs against the revision the consumer
actually forked, never against `main`:

```bash
git show <nearestRev>:<nearestPath> > /tmp/base.ts
diff /tmp/base.ts .consumer-survey/repos/<id>/<path>
```

**Check which side is older before you read the diff as a fork.** `divergent`
assumes the consumer edited our module. That is false when ours is the younger
one — `cloudflare-access` entered the templates on 2026-08-19 by promoting
one consumer's version, and another's copy already existed. Its `nearestRev` is
then not a fork point at all, and diffing against it presents two independent
implementations as one deriving from the other. Every finding carries
`upstreamFirstSeen`; when it postdates the consumer's work, the diff is a
**convergence comparison** — where they agree is the interface — and the low
similarity is mostly upstream having moved on since.

**Then check the finding against current upstream, not just against the fork
point.** A consumer's divergence is real by construction (they edited our code),
but their *reason* for it can be as stale as the code they forked. One consumer's
`cloudflare-token` gave three reasons; one of them, a permission-group name
collision that mints a token which authenticates and then 403s, had already
been fixed on `main` **and fixed more completely than their version**, from the
same incident hit independently. Reporting that as a gap would have been a
patch applied backwards.

So for every `divergent` finding: grep current `main` for the thing they say is
missing before calling it missing. The verdict says their code differs; only
`main` says whether we still lack the capability.

Fixed report schema per finding, so the synthesis step can merge them:

- **capability** — one line, what the consumer can do that zbc cannot
- **evidence** — file:line in their repo, plus the config keys involved
- **why the built-in fell short** — from the diff, not from guessing, and
  confirmed still true on current `main`
- **deployed?** — is it wired into an instance in a `production` environment,
  or does it sit unapplied? Production means evidence; unapplied means opinion.
  An instance file proves *declared*, not applied: most consumers have no
  deploy workflow, so say "declared in production" unless something in the
  checkout shows the apply ran.

From the second run on, start each agent from the difference: the last survey
against this one, the repo's commits since, and whether what the existing cases
say of that consumer still holds. Small consumers share an agent.

Then give each report to a second agent whose only job is to break it: re-check
every "missing on main" in code, every fork against the consumer's dates, every
production claim against an instance file, and look for material the first one
skipped. On 2026-10-18 that amended 91 of 124 findings and added 9 — mostly
gaps main had already closed, and convergences read as forks.

Separately, audit the previous run's cases against `main` before synthesising:
every gap they named is now closed, partly closed, open or obsolete. A closed
one becomes a line in the README; a case whose gaps all closed is retired, and
its remainders move to the case that now owns them.

## Synthesise per module

One pass over all the reports, grouped by module name. This step is the only
one that can see across consumers, and convergence is the thing it is for:

- where independent implementations **agree** — that is the interface
- where they **disagree** — that is the config surface
- where only one went — that is either a real edge case or one project's quirk,
  and saying which is the judgment call this whole exercise is buying

`index.json` already lists each implementation's `configKeys` and `outputKeys`;
start from that table rather than re-reading every file.

Weight the evidence:

1. **independence** — implementations written without seeing each other beat
   copy-paste siblings. Identical files across two repos are one data point
   about the interface, even while being two about the need.
2. **production** — wired into a `production` instance beats an unapplied file.
3. **count** — a ranking signal, never a gate. One `vercel` is a fine case; five
   copies of a Zabaca-operational thing is still not one.

## Write the cases

One file per module at `.consumer-survey/cases/<module>.md`, overwritten each run
— the cases are derived, and `.consumer-survey/` holds the evidence they came
from:

```markdown
# <module> — <new | upgrade | deleted-upstream>

**Consumers:** <ids>  ·  **Deployed in production by:** <ids>

## What they needed
<the capability, one paragraph>

## The interface, from N implementations
<keys everyone chose | keys only some chose, with who>

## What it takes upstream
<concrete change to packages/cli/templates/infra/modules/…, or a new module>

## Evidence
<file:line per consumer, and the nearestRev each divergent one forked from>
```

`deleted-upstream` is an edited copy of a built-in `main` has since deleted
(`index.json` kind `deleted-upstream`, `upstreamDeleted` on the finding): the
question is whether deleting it was right, not what to add to it.

Then a rollup at `.consumer-survey/cases/README.md`: every case, one line each,
ordered by consumer count, `new` and `upgrade` split apart.

Each finding belongs to exactly one case, and the others link to it. Cases are
written in parallel, so decide before writing which case carries each topic two
of them touch; otherwise each defers to the other and neither carries it.

Keep a case to about 700 words before its Evidence heading — 1,100 when it
bundles several needs. Agents that verify everything write four to eight times
that; tighten the draft against itself rather than shipping it. Cut the
verification narration and the repetition, never a consumer, a main file:line
behind a gap, or an open question.

## Where this stops

It produces cases, not commits. Deciding which to build — and whether a
capability belongs upstream at all, given zbc ships to companies that are not
Zabaca — is a human call made against `CLAUDE.md`'s bar. A case that argues its
own promotion has overstepped; it should make the need legible enough that the
call is easy.

Registry maintenance is manual: a new consumer means a new entry in
`.consumer-survey/registry.local.json`, or in `docs/consumers/registry.json`
only if its repository is public. The collector will not discover one on its own,
by design — `access` and `tier` are facts no script can derive.
`access` is `github`, `local:<path>` (a repo on this machine, archived at HEAD
— pull it first) or `ssh:<host>:<path>`; set `root` when `zbc.config.ts` is not
at the repo root. To find unregistered ones, look for `zbc.config.ts` /
`.zbc-vendor.json` under `~/Projects` and on the other machines, and skip worktrees
(`.git` is a file) — most of the hits are worktrees of a registered repo. Then
read every repository's tree in the organisation for the same two files
(`gh api repos/<repo>/git/trees/<branch>?recursive=1`); code search does not
index most of them, and returned zbc alone on the day the tree scan found two.
