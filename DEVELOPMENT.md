# Contributing to aidlc-kit

Entry point for contributors. Details live in [`docs/`](./docs/README.md).

## Local bootstrap

Node.js 24+ and npm.

```sh
npm install
npm test        # build + unit tests
npm run lint    # tsc --noEmit
```

To develop with the repository's own workflow (`.agents/` is gitignored), follow [Dogfooding this repository](./docs/development.md#dogfooding-this-repository).

## Rules for contributors

Each rule names what enforces it. How to extend each area (a domain value, a lifecycle command, a provider, a service use case, a migration, a dashboard script): [Development guide](./docs/development.md#extending-the-codebase).

| Rule | Enforced by |
| --- | --- |
| Domain values (statuses, phases, gates, modes, providers, roles, event types, error codes, environment variable names, limits, timeouts, ports) come from `assets/aidlc/scripts/lib/constants/`: scripts import `constants/index.mjs`, TypeScript imports the `src/model.ts` barrel, the coordination service imports its synced copy of `constants/`, and browser scripts read the generated `AIDLC` global. A value used by one file only is a named constant near the top of that file. Values that only the dashboard needs live in `src/ui/ui-constants.ts`. | Guard tests under `test/unit/guard-*.test.ts` (no inline domain literals; schema and constant agreement). |
| Dependencies point inward: each module has one responsibility and talks to others through small injected interfaces (ports), not through their internals. | Guard tests under `test/unit/guard-*.test.ts` (layering) and code review. |
| New or rewritten code: one statement per line, at most 160 characters per line, 2-space indent, double quotes, semicolons. Do not reformat code you do not touch. | Code review; `npm run lint` type-checks but does not check formatting. |
| Files that the coordination service ships verbatim are listed in `scripts/core-manifest.mjs`; edit the source under `assets/aidlc/scripts/lib/`, never the copy, then run `npm run sync-core`. | `test/unit/constants.test.ts` (every `CORE_COPIES` target is byte-identical to its source). |
| Public surface (CLI flags, JSON on stdout, error texts, saved state format, MCP tool names and schemas, dashboard routes) changes only together with its documentation and test. | Code review and the tests that pin each surface. |

## Contributor documentation

- [Development guide](./docs/development.md) — layout, local commands, boundaries, code style, dogfooding.
- [Testing and release](./docs/testing-and-release.md) — focused tests, Docker/PostgreSQL verification, package smoke test, release checklist.
- [Architecture](./docs/architecture.md) — module ownership and source → bundle → installed flow.
- [Design decisions](./docs/design-decisions.md) — numbered decisions and how to add one.

## Documentation policy

- `README.md` is the fastest path to install and use; everything else goes in `docs/` per [Adding or changing a page](./docs/README.md#adding-or-changing-a-page).
- A public contract change (command, config field, schema, installed asset) updates its guide and test in the same change.
- Never duplicate canonical agent instructions from `assets/aidlc/`; link to them.

## Delivery boundary

Passing verification does not authorise publishing, tagging, committing, or pushing; each needs separate human approval.
