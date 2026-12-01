# ADR-0002 — Branch protection via GitHub repository rulesets

| Field | Value |
|---|---|
| Status | Accepted |
| Date | 2025-11-15 |
| Deciders | @Sangam44957 |
| Related | ARCHITECTURE.md §20.1; ADR-0003 |

## Context

Direct pushes to `main` and unsigned commits are the two most common ways a solo project accumulates untested or unreviewed changes. GitHub's legacy branch-protection rules are per-branch and cannot be exported; rulesets are portable JSON and can be imported via API.

## Decision

Protect `main` with a repository ruleset (`.github/rulesets/main.json`): PR-only merges, linear history, signed commits, no force-push, no deletion, required status checks (install, lint, typecheck, test, codeql, gitleaks, dependency-review). Zero bypass actors. 0 required approvals while solo; raise to 1 when a second maintainer joins.

The `build` check will be added to required status checks once the CI build job exists (§20.4; no roadmap step yet). A required check that has never reported blocks every merge, so it must not be added before the job is live.

## Alternatives considered

| Option | Reason rejected |
|---|---|
| Legacy branch protection rules | Per-branch only; not exportable as JSON; cannot be version-controlled |
| No protection | Any push or force-push can silently rewrite history |

## Consequences

- **Good:** tamper-evident history; every merge is a green CI run; ruleset is version-controlled and reproducible.
- **Bad / trade-off:** ruleset must be imported manually once (GitHub API or UI); own approval does not count so PRs self-merge after CI passes.

**Break-glass procedure:** with zero bypass actors, a broken required check can only be unblocked by a repository admin editing the ruleset directly in GitHub settings. When this happens, the admin must record the bypass in a commit message or issue before re-enabling the check. @Sangam44957 is the designated admin for Phase 0–1.

## STRIDE note

| Threat | Mitigation |
|---|---|
| Spoofing | Signed commits required on branches; GitHub signs squash-merge commits on `main` with its own key, proving "merged via GitHub UI/API". This requires the Ed25519 key to be uploaded as a **Signing key** (step 0.1a), not just an authentication key |
| Tampering | No force-push; linear history; all changes via PR |
| Repudiation | Every merge has a signed commit and a CI run receipt |
| Info disclosure | gitleaks required check blocks secrets in diff |
| DoS / EoP | No bypass actors; admin token required to change ruleset |
