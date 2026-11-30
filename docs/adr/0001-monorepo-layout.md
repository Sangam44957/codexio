# ADR-0001 — pnpm monorepo with packages / apps / infra layout

| Field | Value |
|---|---|
| Status | Accepted |
| Date | 2025-11-22 |
| Deciders | @Sangam44957 |

## Context

Codexio has at least five deployable units (gateway, executor, trajectory, evaluator, web client) plus shared libraries. A monorepo avoids version-skew between internal packages and keeps CI, lint, and type-checking in one place. pnpm workspaces give fast, deduplicated installs with strict hoisting control.

## Decision

Use a pnpm workspace monorepo. Source lives under three top-level directories: `packages/` (shared libraries), `apps/` (deployable services), `infra/` (IaC and runner images). Each workspace member has its own `package.json`; the root `package.json` is private and contains only tooling scripts.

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
