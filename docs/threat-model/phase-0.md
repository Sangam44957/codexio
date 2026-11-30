# Threat Model — Phase 0 (Foundations)

| Field | Value |
|---|---|
| Scope | Repository, CI pipeline, developer machine |
| Date | 2025-11-22 |
| Author | @Sangam44957 |
| Status | Accepted |

## Assets

| Asset | Sensitivity |
|---|---|
| Source code | High — integrity loss enables supply-chain attack |
| `pnpm-lock.yaml` | High — tampering silently swaps dependencies |
| GitHub Actions secrets | Critical — compromise gives arbitrary code execution in CI |
| Developer GPG/SSH keys | Critical — compromise allows signed commits as maintainer |
| CI logs | Low — no secrets printed; build output only |

## Trust boundaries

| Boundary | Crossing |
|---|---|
| Public internet → GitHub | Push/PR requires SSH key or PAT; ruleset enforces PR + signed commits |
| GitHub → Actions runner | GitHub-managed runner; workflow permissions set to `contents: read` |
| Actions runner → npm registry | Outbound only; lockfile pins exact versions |
| Developer machine → GitHub | SSH key; GPG key for commit signing |

## STRIDE analysis

| # | Threat | Component | Mitigation | Status |
|---|---|---|---|---|
| T1 | Spoofing — impersonate maintainer via unsigned commit | Repository | Signed commits required by ruleset (ADR-0002) | Accepted |
| T2 | Spoofing — stolen SSH key used to push | Repository | Ruleset blocks direct push to main; PR + CI still required | Accepted |
| T3 | Tampering — malicious dep injected via lockfile edit | CI / supply chain | `pnpm-lock.yaml` committed; dependency-review action blocks new high CVEs on PR | Accepted |
| T4 | Tampering — workflow file edited to exfiltrate secrets | CI | Branch ruleset requires PR + CI; no bypass actors; workflow permissions `contents: read` | Accepted |
| T5 | Tampering — force-push rewrites history | Repository | Force-push blocked by ruleset (ADR-0002) | Accepted |
| T6 | Repudiation — deny authoring a commit | Repository | Every merged commit is GPG-signed and linked to a PR with CI receipt | Accepted |
| T7 | Information disclosure — secret leaked in CI log | CI | gitleaks required check; no `echo` of env vars in workflows | Accepted |
| T8 | Information disclosure — `.env` committed | Repository | `.env` in `.gitignore`; gitleaks scans diff on every PR | Accepted |
| T9 | Denial of service — Actions minutes exhausted by runaway job | CI | Each job has a `timeout-minutes: 15` cap | Accepted |
| T10 | Elevation of privilege — `pull_request_target` used with untrusted input | CI | No `pull_request_target` trigger used; only `pull_request` | Accepted |
| T11 | Elevation of privilege — compromised third-party Action gains write token | CI | All Actions pinned to commit SHA; `permissions: contents: read` at workflow level | Accepted |

## Residual risks

| Risk | Rationale |
|---|---|
| Single maintainer holds all keys | Accepted for Phase 0 (solo project). Mitigated when second maintainer joins (raise required approvals to 1, add to CODEOWNERS). |
| GitHub-managed runner is a shared environment | Accepted — no secrets beyond GITHUB_TOKEN exist in Phase 0; runner isolation is GitHub's responsibility. Revisit in Phase 3 when executor secrets are added. |

## Review checklist

- [x] All assets listed
- [x] Every trust boundary has at least one STRIDE entry
- [x] No Open items — all threats accepted with documented mitigations
