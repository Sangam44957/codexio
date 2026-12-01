# ADR-0000 — Bootstrap working agreement

| Field | Value |
|---|---|
| Status | Accepted |
| Date | 2025-11-01 |
| Deciders | @Sangam44957 |
| Related | ARCHITECTURE.md §0 |

## Context

Before any CI or branch protection exists, the project needs a lightweight working agreement that governs how AI-assisted increments are produced and reviewed, and what security hygiene applies from the very first commit.

## Decision

AI supplies small, reviewable code increments; Sangam executes, tests and merges each one. Commit signing is configured before the first shipped commit. Credentials are never placed in tracked files. All changes flow through commits and pull requests.

## Alternatives considered

| Option | Reason rejected |
|---|---|
| AI pushes directly to main | No human review gate; violates tamper-evident history goal |
| Defer signing until CI exists | Unsigned early commits become a permanent gap in the audit trail |

## Consequences

- **Good:** every increment is small enough to review in one sitting; signing is in place before history matters.
- **Bad / trade-off:** slower initial velocity; AI cannot self-merge.

## STRIDE note

| Threat | Mitigation |
|---|---|
| Spoofing | Configure commit signing before the first shipped commit |
| Tampering | Review all configuration changes; commit the lockfile |
| Repudiation | Record all changes through commits and pull requests |
| Info disclosure | Keep credentials out of tracked files and output |
| DoS / EoP | Review dependencies; avoid sudo for project commands |

## Limits (as of 2025-11-01)

CI and repository protections are pending; they are not yet enforced. Revisit once ADR-0002 and ADR-0003 are merged.
