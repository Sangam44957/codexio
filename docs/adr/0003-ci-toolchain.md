# ADR-0003 — CI toolchain: GitHub Actions + ESLint + Prettier + tsc + Vitest

| Field | Value |
|---|---|
| Status | Accepted |
| Date | 2025-11-22 |
| Deciders | @Sangam44957 |

## Context

The project needs lint, format, type-check, unit test, SAST, secret scanning, and dependency review on every PR. All tooling must run in CI without a paid tier and must be reproducible locally with a single `pnpm` command.

## Decision

- **CI platform:** GitHub Actions (free tier, native GitHub integration).
- **Lint:** ESLint with `@typescript-eslint` — catches type-aware issues beyond formatting.
- **Format:** Prettier — zero-config, enforced in CI via `--check`.
- **Type-check:** `tsc --noEmit` — full strict mode, no implicit any.
- **Tests:** Vitest — ESM-native, fast, compatible with the pnpm workspace setup.
- **SAST:** CodeQL (GitHub-managed action).
- **Secret scanning:** gitleaks action.
- **Dependency review:** `actions/dependency-review-action` on PRs.

## Consequences

- **Good:** entire quality gate runs in < 2 min on a cold runner; all tools have pnpm scripts so CI and local are identical.
- **Bad / trade-off:** CodeQL adds ~1 min; gitleaks adds ~15 s; both are worth it for the security guarantees.

## STRIDE note

| Threat | Mitigation |
|---|---|
| Spoofing | Actions pinned to commit SHA; no third-party write tokens |
| Tampering | `pnpm-lock.yaml` verified on every run; dependency-review blocks new high CVEs |
| Repudiation | CI logs retained by GitHub; each run linked to a commit |
| Info disclosure | gitleaks blocks secrets; no env secrets printed in logs |
| DoS / EoP | Workflow permissions set to `contents: read`; no `pull_request_target` |
