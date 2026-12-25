# Context Map

zbc holds two bounded contexts of its own. They share a repository and a
runtime, not a vocabulary: the same word means different things on either side
of a line, so each keeps its own glossary.

## Contexts

- [Infrastructure](./CONTEXT.md) — provisions and deploys resources. Modules
  define a resource, instances bind a module to config for one environment,
  `zbc apply` converges them. Spans `packages/cli/` (the CLI and the module
  templates that are its source of truth) and `packages/infra/` (this repo's own
  consumption of them), so it stays at the repository root rather than under a
  single package.
- [Agent](./packages/agent/CONTEXT.md) — runs Claude Agent SDK agents with a
  known token cost and a known blast radius. Lives entirely in
  `packages/agent/`.

## Apps written elsewhere

Each is a context of its own, written in its own repository
([ADR-0032](./docs/adr/0032-an-app-is-written-in-its-own-repository.md)).

- [walgit](./packages/walgit/CONTEXT.md): a git host whose write-ahead log in
  object storage is the source of truth, and agentgit, the public host built on
  it. `packages/walgit/` is a pulled copy of
  [Zabaca/walgit](https://github.com/Zabaca/walgit), glossary included.
- [The space](https://github.com/Zabaca/space): a small company's workspace in
  one Worker. Its words are its own: an "install" there is a company's deployed
  space, not a module instance.

## Relationships

- **The space → Infrastructure**: the space's kit is handed a project's zbc
  modules (`cloudflare`, `cloudflare-access`, `queue`, `r2`, `d1`) and builds
  its instances from them; it imports none. A module change the kit depends on
  is made and reviewed here, and `worker-install-shape.test.ts` in the modules
  holds the shape the kit needs.

- **Agent → Infrastructure**: none yet, and deliberately so. An agent that could
  call `zbc apply` would hold provisioning credentials, which is exactly what the
  Agent context's containment exists to deny it. Any future link is a Custom Tool
  on the host side, never a widened sandbox — see
  [ADR-0001](./packages/agent/docs/adr/0001-coding-agents-work-in-a-disposable-clone.md).
- **This repository → walgit**: the instances in
  `packages/infra/environments/production/`, agentgit's among them, are this
  repository's use of walgit. A change walgit needs is made in Zabaca/walgit and
  pulled.
- **walgit → Infrastructure**: walgit is deployed by the `cloudflare` module like
  any other package, and is otherwise independent. Its own terms are not
  Infrastructure terms: walgit's *Index* is a repository's ref state, nothing to
  do with a module registry.
- **Shared vocabulary**: none. Note the collisions rather than trying to
  reconcile them — Infrastructure's *Module* is a resource definition, while the
  Agent context's nearest equivalent is a Profile; Infrastructure's *ephemeral*
  means "destroyed and recreated on every apply", while a Workspace is disposable
  in a different sense (thrown away after one run, never recreated); and *Agent* is a Claude Agent SDK run in one context and
  agentgit's entire audience in another.

## Decisions

- Repository-wide decisions: [`docs/adr/`](./docs/adr/)
- walgit's decisions:
  [`docs/adr/` in Zabaca/walgit](https://github.com/Zabaca/walgit/tree/main/docs/adr),
  those taken here before it left included
- Agent-context decisions: [`packages/agent/docs/adr/`](./packages/agent/docs/adr/)
