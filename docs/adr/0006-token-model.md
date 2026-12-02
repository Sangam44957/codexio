# ADR-0006 — Refresh-token families

Proposed for review on 2026-12-03, step 1.8.

Each login creates a family with an absolute expiry. The API issues a 256-bit random refresh token in an HttpOnly, SameSite=Strict cookie and stores its SHA-256 digest. Production requires Secure cookies.

Refresh and logout take a PostgreSQL row lock on the family and read token state after acquiring it. Rotation consumes the current token and inserts its successor in one transaction. Reuse of a consumed token revokes the family. Concurrent refreshes from two browser tabs can therefore end that login.

A separate login has its own family. Access JWTs already issued remain valid until their expiry under the existing access-token policy.
