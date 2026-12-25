# {{PROJECT_NAME}}

This project uses [zbc](https://github.com/Zabaca/zbc) for infrastructure scaffolding.

The `zbc` Claude Code plugin teaches the rest: the `zbc` skill for operating
this project (instances, imports, secrets, apply/destroy), and `zbc-module` for
writing a module. `.claude/settings.json` enables it. To install it by hand, run
`/plugin marketplace add Zabaca/zbc` and then `/plugin install zbc@zbc`.

## Layout

- `packages/infra/`: infrastructure code (zbc modules)
- `packages/infra/environments/`: per-environment config (`production`, `preview`)
- `packages/infra/modules/`: in copy mode, vendored infra modules (yours to change, see Changing zbc's code below); in subtree mode, your own modules (edit freely)
- `vendor/zbc/`: in subtree mode only, the zbc engine + built-in modules as a git subtree of Zabaca/zbc-core. Update with `bunx @zabaca/zbc@latest update` and do what its report says (the version this project runs is pinned in `package.json` and the workflows, so the bare command changes nothing); the files in it are yours to change (see Changing zbc's code below), in commits that touch only `vendor/zbc/` so each change is one commit with one reason; write your own new files outside it, because `zbc update` names any file in the prefix that zbc-core does not ship
- `.zbc-vendor.json`: where each zbc copy in this project came from: the engine (mode, CLI version, core ref), each vendored app (repository, ref, commit) and, under `templates`, each app template `zbc add` copied (CLI version, commit when known, folder). Committed; refreshed by `zbc update`; `zbc apply` warns when it has drifted from the CLI running it
- `zbc.config.ts`: project-level zbc config
- `.sops.yaml`: SOPS encryption rules for secrets

## Common commands

- `bun install`: install dependencies
- `bunx @zabaca/zbc add <module>`, vendor an infra module (`turso`, `cloudflare`, `cloudflare-email`, `r2`) or scaffold an app template (`secret-relay`: the browser-based secret request relay; each auto-vendors its module dependencies), or pull a vendored app as a git subtree, `space` (a company's mail, chat and calls, calendar, forms and signed documents, clients and knowledge in one Worker) into `vendor/space/` or `walgit` (a git host) into `packages/walgit/`, which `bunx @zabaca/zbc update <name>` later updates
- `bunx @zabaca/zbc apply <env>`: apply infrastructure for an environment
- `bunx @zabaca/zbc apply <env> --json <path>`: the same, plus the result (`{ env, instances: [{ name, module, outputs }] }`) written to a file. Treat that file as secret: outputs carry credentials
- `bunx @zabaca/zbc list <env>`: what the environment declares, in dependency order (add `--json` for a machine-readable listing, `--check` to also validate every instance's config without applying)
- `bunx @zabaca/zbc secret get <env> <key>`: print one decrypted secret on stdout, for `TOKEN=$(…)` in a local script
- `bunx @zabaca/zbc destroy <env>`: tear down every instance in an environment that defines a destroy

## Conventions

- `packages/infra/modules/*` in copy mode is vendored from `@zabaca/zbc`. `zbc update` refreshes the ones you have not edited and names the ones you have.
- Secrets are SOPS-encrypted under `packages/infra/environments/<env>/`. Decrypt only when needed; never commit plaintext.

## Domain docs

The project's vocabulary and decisions are written down as it goes, each file created when its first term or decision appears:

- `CONTEXT.md`: the glossary (with a `CONTEXT-MAP.md` once there are several contexts). The names are ours; a skill that says `GLOSSARY.md` means this file.
- `docs/adr/`: one numbered file per decision, with its reason.
- `docs/agents/domain.md`: how to read and keep them. Read it before naming a domain concept or making a decision.

## Changing zbc's code in this project

- The engine, the modules and the apps zbc copied or pulled into this repository are yours to change when the need is your own or cannot wait. Commit a change that touches only the copy, say in the message what failed or was needed, and for a difference meant to last say why once in the changed file's header comment. `zbc update` merges over your change or names it and keeps it, and never discards it unasked; your own new files go outside the copy's folder.
- A change meant for every zbc project goes upstream first, as a pull request against Zabaca/zbc, never against the generated Zabaca/zbc-core. A change to a pulled app meant for every project goes to the app's own repository, Zabaca/space or Zabaca/walgit.
- Why, and what an update does with your change: [ADR-0025](https://github.com/Zabaca/zbc/blob/main/docs/adr/0025-a-consumer-changes-its-own-copy-and-a-change-for-everyone-is-a-pull-request-here.md).
