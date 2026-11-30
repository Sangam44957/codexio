# ADR-0002 — Branch protection via GitHub repository rulesets

| Field | Value |
|---|---|
| Status | Accepted |
| Date | 2025-11-22 |
| Deciders | @Sangam44957 |

## Context

Direct pushes to `main` and unsigned commits are the two most common ways a solo project accumulates untested or unreviewed changes. GitHub's legacy branch-protection rules are per-branch and cannot be exported; rulesets are portable JSON and can be imported via API.

## Decision

Protect `main` with a repository ruleset (`.github/rulesets/main.json`): PR-only merges, linear history, signed commits, no force-push, no deletion, required status checks (install, lint, typecheck, test, codeql, gitleaks, dependency-review). Zero bypass actors. 0 required approvals while solo; raise to 1 when a second maintainer joins.

## Consequences

- **Good:** tamper-evident history; every merge is a green CI run; ruleset is version-controlled and reproducible.
- **Bad / trade-off:** ruleset must be imported manually once (GitHub API or UI); own approval does not count so PRs self-merge after CI passes.

## STRIDE note

| Threat | Mitigation |
|---|---|
| Spoofing | Signed commits required; committer identity verified by GitHub |
| Tampering | No force-push; linear history; all changes via PR |
| Repudiation | Every merge has a signed commit and a CI run receipt |
| Info disclosure | gitleaks required check blocks secrets in diff |
| DoS / EoP | No bypass actors; admin token required to change ruleset |
