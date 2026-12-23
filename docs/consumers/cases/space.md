# space: upgrade, app

**Consumers:** ceo (`space`, edited; `key-broker`, copied), leeandco (`space`, stale and unedited)  ·  **Deployed in production by:** ceo (applied by hand, part of the edits shown). leeandco declares it in an environment of its own; its present version is not shown applied.

The first case about a vendored app and not a module. ceo's copy differs from
the newest version of `space` in 389 files, with 102 added and 27 removed, of
1,438. None matches an older revision of ours, so none is an artefact of
version.

**Do not read this as 389 shortfalls, or as contributions on their way.** The
edits are deliberate and are made by zbc's own authors. Since 2026-12-12 ceo's
rule is that every space change it needs is made in its own copy and applied
from there. Upstream's `space` has had no commit since 2026-12-11: the
product's development now happens in that copy.

## What they needed

Mostly features the app lacks, a few incident fixes, and a faster test suite.
Of the 389 edited files 187 are code, 165 tests and 37 documents; 17 are
trivial.

| Package | Edited / added / removed | In general words |
|---|---|---|
| `inbox` | 99 / 18 / 20 | The Telegram mailbox retired; for texts, group names, documents and contact cards; files on replies and drafts; a shorter search output |
| `space` (the shell) | 129 / 17 / 7 | Screens for the rest, and most of the test rewrite |
| `meet` | 31 / 20 / 0 | Connected chats: a stored position, read marks, rooms left out, files in and a picture out, a first message to someone met in a group; reactions |
| `forms` | 36 / 25 / 0 | Templates, webhooks, emailed codes, a public verify page, delivery reports |
| `telegram-bridge` | 27 / 7 / 0 | Speaks Meet's wire instead of the inbox's; a dry run |
| `texts-bridge` | 10 / 5 / 0 | Its session kept in a sealed bucket object; unfinished attachments |
| `calendar` | 11 / 2 / 0 | Failed, refused and moved bookings close or keep their call |
| `workspace`, `clients`, `knowledge` | 39 / 8 / 0 | Everyone in an install reads, only owners change; a store repairs itself after a deploy |
| `kit`, docs, root | 7 / 0 / 0 | One new optional install setting, `stores.meetBucket` |

leeandco has made no edit. It holds v0.4.22, nine versions behind; the wrapper it wrote around the inbox script is
[cli-gaps](./cli-gaps.md)'s.

## What is undecided

- **Waiting, or staying?** The copy says so for part of it: 96 of its files
  carry a header marking the difference as meant to last. The other 395 edited
  or added files say neither.
- **Two fixes are waiting in the open:** #314 (a picture's kind in texts) and
  #315 (contact names in text groups), opened on 2026-12-11 and 12. Twelve
  of their thirteen files have since moved on in ceo's copy.
- **Nothing carries the rest.** ceo's rule leaves it to a weekly reading of its
  own copies. That job was suspended on 2026-12-22, and whether it ever filed a
  space change is not shown.
- **Numbers taken twice.** ceo's copy used the next ones upstream would hand
  out, so an update could bring a second file with the same number:

| Sequence | Main ends at | ceo's copy uses |
|---|---|---|
| `forms` migrations | 0006 | 0007 to 0011 |
| `meet` ADRs | 0013 | 0014 to 0017 |
| `space` ADRs | 0027 | 0028 |
| `workspace` ADRs | 0007 | 0008 |

  Migrations are recorded by file name once applied, so ceo's five cannot
  simply be renumbered afterwards.
- **The policy.** ADR-0025 point 3 says a change meant for everyone is written
  upstream first. ceo departs from it for the space only, on purpose. Its
  engine, modules and Key Broker still follow it.

## What it takes upstream

A decision before any code, and it is the owner's:

1. **Bring the work back**, package by package, with #314 and #315 taken from
   ceo's later files. The retired mailbox in `inbox` and the bridge's new wire
   belong together.
2. **Or declare the split**: say in the app's README that ceo's copy leads, and
   stop handing out numbers it has used.
3. **Either way, reserve the numbers** above before the next migration or ADR.

One gap is zbc's own. `zbc update space` lists what differs from the pulled
commit, for whoever pulls (`packages/cli/src/utils/vendored-app.ts:215-268`).
It names files and not whether each is meant to last, and nothing reads the
header marks.

## Second part: the copied `key-broker` template

ceo runs its copy in production. `src/` is byte for byte
the template's, then and now. Four files read as edited; two are real:

- `README.md` and a comment in `wrangler.jsonc`: ceo gives the hostname to the
  instance's `routes`, where the template's README puts a `custom_domain` in
  `wrangler.jsonc`.
- The two tests are ceo's own. The template had none until #317 took reworded
  versions, so they now differ from ours. An artefact, not a fork.

It asks nothing of the template except, perhaps, a line naming the `routes`
form.

## Closed since the last run

- **#308**: a copied app template records its source in the project's stamp, so
  the survey can read it. ceo's copy has the entry.
- **#317**: the template carries tests.
- Last run found both copies of `space` unedited. True then; ceo's edits begin
  on 2026-12-11.

## Evidence

Main is d450030; its newest `space` is 0.4.31 (`07c1c0a`). App paths are under
`packages/cli/templates/apps/space/` on main and `vendor/space/` in a consumer.

- **ceo** (2ece5ca): stamp at v0.4.31. The rule: `CLAUDE.md:48`,
  `docs/agents/open-source-copies.md` ("When to change Home's copy"). 79
  commits, 75 of them wholly inside the prefix. Compared by git blob with
  `07c1c0a`; the counts match `.consumer-survey/ceo.json`.
  - Numbers: `packages/forms/migrations/`, and `docs/adr/` in `packages/meet`,
    `packages/space` and `packages/workspace`, listed on both sides.
  - `kit/install-file.ts:67, 188-190` (`meetBucket`).
  - The mark: 96 files whose header says "difference from the public copy", 31
    of them in `telegram-bridge` and 24 in `space`.
  - Applied: 2026-12-12 and 2026-12-13, by its own install records; the texts
    bridge with its sealed session on 2026-12-19. No apply record was found for
    the forms, booking, reactions or reply-file work dated 2026-12-14 and
    later.
  - CI never deploys the space; a push that touches forms prints a reminder to
    apply it by hand (`.github/workflows/production.yml:258-274`).
- **leeandco** (3d4d3a2): stamp at v0.4.22, taken 2026-12-06 and recorded then
  as prepared, not applied. 99 files stale, 55 not yet there, none edited. Its
  inbox store migrates one way, so the step cannot be undone by re-applying the
  old version (`docs/runbooks/space-install.md`).
- **Upstream**: pull requests #314 (6 files) and #315 (7 files), open on
  2026-12-23.
- **key-broker**: ceo `packages/key-broker/`, copied at `e8fdd23`; template at
  `packages/cli/templates/apps/key-broker/`, last changed by `26b7ce1` (#317).
