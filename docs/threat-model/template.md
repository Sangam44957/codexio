# Threat Model — <Component / Phase>

| Field | Value |
|---|---|
| Scope | |
| Date | YYYY-MM-DD |
| Author | @handle |
| Status | Draft \| Reviewed \| Accepted |
| Related | ARCHITECTURE.md §…, LLD, ADRs |

## Assets

| Asset | Sensitivity | Where it lives |
|---|---|---|

## Attacker model

Who can reach what (unauthenticated user, malicious candidate, compromised dependency…). See ARCHITECTURE.md §4.2.

## Trust boundaries

| ID | Crossing | Architecture ref |
|---|---|---|
| TB1 | internet → gateway | §14.1 |

## STRIDE analysis

One or more rows per category per boundary. Status: Open \| Mitigated \| Accepted.

| # | Boundary | Threat | Component | Mitigation | Verified by | Owner → target step | Status |
|---|---|---|---|---|---|---|---|
| T1 | TB1 | Spoofing | | | | | Open |

## Residual risks

| Risk | Rationale | Revisit at |
|---|---|---|

## Review checklist

- [ ] All assets listed
- [ ] Every trust boundary has ≥ 1 STRIDE entry
- [ ] Every Open item has an owner and target step
- [ ] Every Mitigated item names the test that proves it
