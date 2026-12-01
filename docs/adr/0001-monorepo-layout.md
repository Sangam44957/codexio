# ADR-0001 — pnpm monorepo with packages / apps / infra layout

| Field | Value |
|---|---|
| Status | Accepted |
| Date | 2025-11-08 |
| Deciders | @Sangam44957 |
| Related | ARCHITECTURE.md §5.3, §20.1 |

## Context

Codexio has six deployable services (gateway, api, realtime, executor, evaluator, web) plus shared libraries. `packages/trajectory` is a library, not a deployable. A monorepo avoids version-skew between internal packages and keeps CI, lint, and type-checking in one place. pnpm workspaces give fast, deduplicated installs with strict hoisting control.

## Decision

Use a pnpm workspace monorepo. Source lives under `packages/` (shared libraries), `apps/` (deployable services), and `infra/` (IaC and runner images). Additional top-level directories `bench/`, `docs/`, and `.github/` hold benchmarks, documentation, and repository configuration respectively. Each workspace member has its own `package.json`; the root `package.json` is private and contains only tooling scripts.

The **extract-by-pressure rule** governs future splits: a package moves to its own repository only when its release cadence, runtime, or security boundary makes the monorepo a net liability — not speculatively.

## Alternatives considered

| Option | Reason rejected |
|---|---|
| Polyrepo (one repo per service) | Cross-package refactors require coordinated PRs; version skew between shared libraries is hard to prevent |
| Nx monorepo | Adds a build-graph abstraction layer before the project has enough packages to justify it; pnpm workspaces are sufficient |

## Consequences

- **Good:** single `pnpm install`, atomic cross-package refactors, one lint/type-check/test run in CI.
- **Bad / trade-off:** all services share one Node version; large `node_modules` at root; contributors must learn pnpm workspace commands.

## STRIDE note

| Threat | Mitigation |
|---|---|
| Spoofing | n/a for layout |
| Tampering | `pnpm-lock.yaml` committed; Dependabot monitors deps |
| Repudiation | All layout changes go through signed commits + PR |
| Info disclosure | `.env` files git-ignored; secrets never in `package.json` |
| DoS / EoP | n/a for layout |
