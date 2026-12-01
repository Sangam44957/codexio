# ADR-0003 — CI toolchain: GitHub Actions + ESLint + Prettier + tsc + Vitest

| Field | Value |
|---|---|
| Status | Accepted |
| Date | 2025-11-15 |
| Deciders | @Sangam44957 |
| Related | ARCHITECTURE.md §20.1; ADR-0002 |

## Context

The project needs lint, format, type-check, unit test, SAST, secret scanning, and dependency review on every PR. All tooling must run in CI without a paid tier and must be reproducible locally with a single `pnpm` command.

Note: CodeQL and `actions/dependency-review-action` are free only on **public** repositories. Codexio is planned as an open-source platform with a public repo, which is consistent with this constraint. Confirm on the [GitHub Actions billing page](https://docs.github.com/en/billing/managing-billing-for-your-products/managing-billing-for-github-actions/about-billing-for-github-actions) before making the repo private.

## Decision

- **CI platform:** GitHub Actions (free tier on public repos, native GitHub integration).
- **Lint:** ESLint with `@typescript-eslint` — catches type-aware issues beyond formatting.
- **Format:** Prettier — zero-config, enforced in CI via `--check`.
- **Type-check:** `tsc --noEmit` — full strict mode, no implicit any.
- **Tests:** Vitest — ESM-native, fast, compatible with the pnpm workspace setup.
- **SAST:** CodeQL (GitHub-managed action).
- **Secret scanning:** gitleaks action.
- **Dependency review:** `actions/dependency-review-action` on PRs.

## Alternatives considered

| Option | Reason rejected |
|---|---|
| Jest | CommonJS-first; requires extra ESM transform config in a pure-ESM workspace |
| Biome (lint + format) | Immature TypeScript type-aware rules compared to `@typescript-eslint` at decision time |
| Self-hosted SAST | Operational overhead; CodeQL is sufficient for the threat model |

## Consequences

- **Good:** entire quality gate expected to run in under 2 minutes on a cold runner (to be measured at step 0.6); all tools have pnpm scripts so CI and local are identical.
- **Bad / trade-off:** CodeQL adds an expected ~1 min; gitleaks adds an expected ~15 s; both are worth it for the security guarantees. Actual times will be recorded in `docs/benchmarks/` at step 0.6.

## STRIDE note

| Threat | Mitigation |
|---|---|
| Spoofing | Actions pinned to commit SHA; no third-party write tokens |
| Tampering | `pnpm install --frozen-lockfile` on every CI run; dependency-review blocks new high CVEs |
| Repudiation | CI logs retained by GitHub; each run linked to a commit |
| Info disclosure | gitleaks blocks secrets; no env secrets printed in logs |
| DoS / EoP | Workflow permissions set to `contents: read`; no `pull_request_target` |
