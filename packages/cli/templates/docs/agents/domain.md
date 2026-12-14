# Domain docs

How to use this project's domain documentation when exploring or changing the code, and how to keep it.

## Before exploring, read these

- **`CONTEXT.md`** at the repo root: the glossary. A project with several packages that each speak their own language also has a **`CONTEXT-MAP.md`** naming the contexts and pointing at each one's `CONTEXT.md`; read the map first, then only the glossary for the context you are in.
- **`docs/adr/`** (and a package's own `docs/adr/`): the decisions and their reasons. Read the ones that touch the area you are about to work in.

If one of these does not exist yet, proceed without it and do not flag its absence. Each is created when its first term or decision appears, not before.

## File names

`CONTEXT.md` and `CONTEXT-MAP.md` are the names here. The upstream `domain-modeling` skill (mattpocock/skills) now says `GLOSSARY.md` and `GLOSSARY-MAP.md`; read its names as these, and write these. Where the skill and this file disagree, this file wins.

## Use the glossary's vocabulary

When your output names a domain concept (an issue title, a test name, a commit message, a refactor proposal), use the term as `CONTEXT.md` defines it, and none of the words it lists under _Avoid_.

A concept you need that the glossary lacks is a signal: either you are inventing language the project does not use (reconsider), or there is a real gap (add the term to `CONTEXT.md` in the same change).

## Record decisions as ADRs

A change that makes or reverses a decision (a new trust boundary, a new store, a new way something starts, the reason for a limit) gets an ADR in `docs/adr/`, numbered after the last one: a title that states the decision, a paragraph saying what was chosen over what and why, then `## Consequences`. A change to a decision already recorded amends that ADR with a dated paragraph instead of writing a second one. The README points to the ADR rather than repeating it.

## Keeping them

- **A new or renamed domain noun** goes into `CONTEXT.md` in the same change.
- **A feature a change removes** takes its ADRs with it in the same change: each is marked superseded, with a link to what replaced it, or withdrawn, in its status line.
- **One number per ADR.** Two branches that each take the next number collide when the second merges: renumber the later one and repoint every link to it in the same change.

## Flag ADR conflicts

If your output contradicts an existing ADR, say so explicitly rather than silently overriding it:

> _Contradicts ADR 0002 (strangers' HTML on a separate site), but worth reopening because..._
