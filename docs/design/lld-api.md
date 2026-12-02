# LLD — `api` service (auth, users, rooms)

| Field | Value |
|---|---|
| Status | Proposed |
| Date | 2026-12-01 |
| Owner | @Sangam44957 |
| Phase | 1 — Walking skeleton |
| Scope | `POST /v1/auth/*`, `GET /.well-known/jwks.json`, `GET /v1/me`, `/v1/rooms/*` |
| Related | ARCHITECTURE.md §0.6, §7.2, §8.2, §9.1, §10.1, §14.3; ADR-0001, ADR-0005 (pending), ADR-0008 (pending) |

This is the code-level LLD required by step 1.0. It is written **before** the
first `api` build step (1.1) and follows the 12-section template in
ARCHITECTURE.md §0.6. It covers auth, users and rooms only; runs, evaluations,
problems and the WebSocket protocol are separate documents or later phases.

---

## 1. Scope and responsibilities

**The `api` service is the relational source of truth** for accounts, rooms and
room membership. It is a stateless Fastify HTTP service that owns the `api`
Postgres schema.

In scope for this document:

- Account lifecycle: register, login, logout, refresh rotation, JWKS.
- Current user (`GET /v1/me`).
- Rooms: create, list, get, join-ticket issuance, end session.
- Room membership and room-level roles.
- Audit records and outbox rows for the events this scope emits.

Out of scope (defined elsewhere):

| Concern | Where |
|---|---|
| Problems bank API | Phase 6 / `lld-evaluator.md` |
| Runs and evaluation endpoints | Phase 2–3, 6 / later LLDs |
| WebSocket transport and sync | Phase 4 / `lld-realtime.md` |
| Admin user management, audit viewer | Phase 9 |
| Email verification, password reset, MFA | Not in the MVP roadmap — open questions §12 |
| Gateway TLS, rate limiting, headers | §7.1, step 1.9 |

**Owns:** schema `api` (users, refresh tokens, rooms, participants, room
invites, audit log, outbox). **Calls:** Postgres (via PgBouncer), Redis (rate limits from 1.9,
outbox relay from Phase 2), `realtime` internal HTTP (from Phase 3, not this
scope).

---

## 2. Modules, ports and dependency direction

Dependencies point inward: `transport → application → domain`, and
`infrastructure` implements ports declared by `application`. `domain` has no
I/O imports.

```mermaid
flowchart LR
  subgraph transport
    HTTP[Fastify routes + Zod schemas]
    MW[auth guard, request-id, error mapper]
  end
  subgraph application
    AUTH[AuthService]
    USERS[UserService]
    ROOMS[RoomService]
    PORTS[["ports: UserRepo, RefreshTokenRepo, RoomRepo, RateLimiter, Clock, PasswordHasher, TokenSigner, AuditSink, OutboxSink"]]
  end
  subgraph domain
    D[User, Room, RoomParticipant, RoomStatus, errors]
  end
  subgraph infrastructure
    PG[(Postgres repos)]
    ARGON[argon2id hasher]
    JWT[Ed25519 signer / JWKS]
    REDIS[(Redis rate limiter)]
  end
  HTTP --> AUTH
  HTTP --> USERS
  HTTP --> ROOMS
  AUTH --> PORTS
  USERS --> PORTS
  ROOMS --> PORTS
  PORTS --> D
  PG -.implements.-> PORTS
  ARGON -.implements.-> PORTS
  JWT -.implements.-> PORTS
  REDIS -.implements.-> PORTS
```

Planned layout (created from step 1.1):

```
apps/api/src/
  app.ts                 # Fastify instance, plugins, error handler
  server.ts              # boot, config, graceful shutdown
  transport/http/        # routes, schemas, auth guard
  application/           # use cases + port interfaces
  domain/                # entities, state machine, typed errors
  infrastructure/        # postgres, argon2, jwt, redis, logger
  migrations/            # plain SQL up/down
```

| Port | Methods (application-facing) | Adapter |
|---|---|---|
| `UserRepo` | `insert`, `findByEmail`, `findById`, `setDisabled` | Postgres |
| `RefreshTokenRepo` | `insertFamily`, `findActiveForUpdate`, `rotate`, `revokeFamily`, `setFamilyExpiry` | Postgres |
| `RoomRepo` | `createWithOwner`, `listForMember`, `findForMember`, `transition`, `addParticipants`, `pendingInvites`, `consumeInvites` | Postgres |
| `PasswordHasher` | `hash`, `verify`, `needsRehash` | argon2id |
| `TokenSigner` | `signAccess`, `signRoomTicket`, `jwks` | Ed25519 JWT |
| `Clock` | `now()` | system |
| `AuditSink` | `record(event)` | Postgres `audit_log` |
| `OutboxSink` | `append(tx, stream, payload)` | Postgres `outbox` |

Domain errors (`EmailTaken`, `InvalidCredentials`, `RoomNotFound`,
`RoomEnded`, `InvalidTransition`, `VersionConflict`) are mapped to problem
documents in one transport-level error handler.

---

## 3. Public contracts

### 3.1 Conventions

- Base path `/v1`; JSON only (`application/json`), UTF-8. Error content type is
  `application/problem+json` (RFC 9457).
- Every request body/query/params is parsed with a **`.strict()`** Zod schema;
  unknown keys are `400 validation_failed` (no mass assignment).
- Authentication is `Authorization: Bearer <access JWT>`. The refresh cookie is
  only accepted by `/v1/auth/refresh` and `/v1/auth/logout`.
- From step 2.2, resource-creating endpoints (`POST /v1/rooms`, run requests)
  accept `Idempotency-Key`. Until then, room creation is **not** idempotent and
  a retried request creates a second room; auth endpoints are exempt because
  they are naturally retry-safe.
- Pagination is cursor-based: opaque base64url cursor over `id` only (UUIDv7 is
  time-ordered, so `ORDER BY id DESC` is equivalent and avoids microsecond
  truncation skipping rows), default `limit=20`, max `100`.
- Timestamps are ISO 8601 UTC with milliseconds. IDs are UUIDv7 strings.
- Every response carries `X-Request-Id`; the same value appears in logs and as
  `request_id` in problem documents. `problem.instance` contains the request
  path (e.g. `/v1/auth/register`).
- A non-member request for an existing room is `404 not_found`, never `403`
  (OWASP API1/BOLA, §7.2).
- Request body cap is 64 KiB in `api` (gateway cap is 1 MiB, §7.1).
- No CORS is configured: the web client and API share the gateway origin
  (§7.1). Adding a second origin is a contract change, not a config toggle.

### 3.2 Shared schemas

```
UserId      = uuid v7
RoomId      = uuid v7
Email       = string, trimmed, lower-cased, 3..254, RFC 5322 practical subset
Password    = string, 12..128 code points (no composition rules)
DisplayName = string, trimmed, 1..80 code points
GlobalRole  = 'interviewer' | 'candidate' | 'admin'
RoomRole    = 'owner' | 'interviewer' | 'candidate' | 'observer'
Language    = 'python' | 'javascript'
RoomStatus  = 'scheduled' | 'live' | 'ended'
```

`User` (never contains `password_hash`):

```json
{
  "id": "01935f6a-...",
  "email": "ada@example.com",
  "display_name": "Ada Lovelace",
  "role": "candidate",
  "created_at": "2026-12-01T10:00:00.000Z",
  "disabled_at": null
}
```

`RoomSummary`:

```json
{
  "id": "01935f6b-...",
  "title": "Two Sum",
  "language": "python",
  "problem_id": null,
  "status": "scheduled",
  "version": 1,
  "created_at": "2026-12-01T10:00:00.000Z",
  "started_at": null,
  "ended_at": null,
  "my_role": "owner"
}
```

`RoomDetail` = `RoomSummary` + `participants`:

```json
{
  "participants": [
    {
      "user_id": "01935f6a-...",
      "display_name": "Ada Lovelace",
      "email": "ada@example.com",
      "role": "owner",
      "added_at": "2026-12-01T10:00:00.000Z"
    }
  ],
  "pending_invites": [
    {
      "email": "grace@example.com",
      "role": "candidate",
      "added_at": "2026-12-01T10:00:00.000Z"
    }
  ]
}
```

`email` and `pending_invites` are included only when the caller is the room
owner or a global admin.

### 3.3 Endpoint catalogue

| Method & path | Auth | Success | Purpose |
|---|---|---|---|
| `POST /v1/auth/register` | Public | `201 User` | Create an account |
| `POST /v1/auth/login` | Public | `200 Tokens` + cookie | Verify credentials, start a session |
| `POST /v1/auth/refresh` | Refresh cookie + CSRF header | `200 Tokens` + rotated cookie | Rotate the refresh token |
| `POST /v1/auth/logout` | Refresh cookie + CSRF header | `204` | Revoke the token family |
| `GET /.well-known/jwks.json` | Public | `200 JWKS` | Public verification keys |
| `GET /v1/me` | Access token | `200 User` | Current account |
| `POST /v1/rooms` | Interviewer/admin | `201 RoomDetail` | Create room + owner membership |
| `GET /v1/rooms` | Access token | `200 RoomPage` | Rooms the caller belongs to |
| `GET /v1/rooms/:id` | Room member | `200 RoomDetail` | One room |
| `POST /v1/rooms/:id/join` | Room member | `200 Ticket` | 30 s single-use WS ticket (implemented 4.2) |
| `POST /v1/rooms/:id/end` | Owner or admin | `200 RoomDetail` | End the session (step 2.4) |
| `GET /healthz`, `GET /readyz` | Internal | `200` / `503` | Liveness / readiness (step 1.3–1.4) |

**B3 — authorization matrix for this scope.** This is the §14.3 RBAC table
applied to the contracts above. The owner is derived from the `owner` row in
`room_participants`, never from a client field. Every global-admin action on a
room is written to `audit_log` as `room.admin_access`.

| Action | Admin | Owner (interviewer) | Interviewer, non-owner | Candidate | Observer |
|---|---|---|---|---|---|
| Register / login / refresh / logout / `GET /v1/me` | self | self | self | self | self |
| `POST /v1/rooms` | ✔ | ✔ | ✔ | — | — |
| `GET /v1/rooms`, `GET /v1/rooms/:id` | ✔ (audited) | ✔ | ✔ if member | ✔ if member | ✔ if member |
| Invite participants at creation | ✔ (audited) | ✔ | — | — | — |
| `POST /v1/rooms/:id/join` | ✔ (audited) | ✔ | ✔ if member | ✔ if member | ✔ if member, read-only |
| `POST /v1/rooms/:id/end` (step 2.4) | ✔ (audited) | ✔ | — | — | — |
| Manage users / audit log | ✔ | — | — | — | — |

#### `POST /v1/auth/register`

Request:

```json
{
  "email": "ada@example.com",
  "password": "correct horse battery staple",
  "display_name": "Ada Lovelace",
  "role": "candidate"
}
```

- `role` accepts only `interviewer` or `candidate`; `admin` is not
  self-assignable (`400 validation_failed`).
- Duplicate email (case-insensitive) → `409 email_taken`.
- Password is hashed with argon2id; the plaintext is never persisted or logged.
- No tokens are issued; the client calls `login` next.
- `Location` header is omitted (it would point at `/v1/me`, the caller's own
  resource, not the created resource).

Response `201`:

```json
{
  "id": "01935f6a-...",
  "email": "ada@example.com",
  "display_name": "Ada Lovelace",
  "role": "candidate",
  "created_at": "2026-12-01T10:00:00.000Z",
  "disabled_at": null
}
```

#### `POST /v1/auth/login`

Request: `{ "email": "...", "password": "..." }`.

Response `200`:

```json
{ "access_token": "<jwt>", "token_type": "Bearer", "expires_in": 900 }
```

```
Set-Cookie: codexio_refresh=<opaque>; HttpOnly; Secure; SameSite=Strict;
            Path=/v1/auth; Max-Age=2592000
```

- Unknown email and wrong password both return `401 invalid_credentials`.
  A dummy argon2id verify runs when the email is unknown to equalize timing.
- Disabled account with correct credentials → `403 account_disabled`.
- Per-IP and per-account rate limits → `429 rate_limited` + `Retry-After`.

#### `POST /v1/auth/refresh`

No body. Requires the refresh cookie **and** `X-Codexio-CSRF: 1` (custom-header
CSRF defence in addition to `SameSite=Strict`). Missing header → `403
csrf_failed`.

Response `200`: same shape as login, with a new refresh cookie.

- The API looks up the SHA-256 hash, locks the family row, then reads the current token state and rotates it.
- Replaying an already-rotated token → `401 refresh_reused`; the **entire
  family** is revoked and the cookie is cleared.
- Expired/unknown token → `401 refresh_invalid`.

#### `POST /v1/auth/logout`

Cookie + CSRF header. Revokes the presented token's family, clears the cookie,
returns `204`. Missing/expired cookie still returns `204` (idempotent).

#### `GET /.well-known/jwks.json`

```json
{
  "keys": [
    {
      "kty": "OKP",
      "crv": "Ed25519",
      "x": "<base64url public key>",
      "kid": "ed-2026-12",
      "use": "sig",
      "alg": "EdDSA"
    }
  ]
}
```

`Cache-Control: public, max-age=300`. Private keys never leave the service.
During key rotation two `kid` entries appear in the JWKS; the previous key is
retained for at least one access-token TTL (see ADR-0008, Q8).

Verifiers must reject `alg:none`, any non-EdDSA algorithm, and an unknown
`kid` (one JWKS refresh is allowed; still unknown → `401 token_invalid`). A
room ticket must be rejected as an access token and vice versa — the `aud`
claim is the only separator.

#### `GET /v1/me`

Requires a valid access token. Response `200 User`; `401 unauthorized` or
`401 token_expired` otherwise.

#### `POST /v1/rooms`

Allowed for global `interviewer` or `admin` (RBAC §14.3). Request:

```json
{
  "title": "Two Sum",
  "language": "python",
  "problem_id": null,
  "participants": [{ "email": "grace@example.com", "role": "candidate" }]
}
```

- `title` 1..120 characters; `language` ∈ `python|javascript`;
  `problem_id` optional UUID that must exist.
- `participants` is optional (0..8). Existing emails become participants;
  unknown emails become pending invites in `api.room_invites`, converted to
  participants when that user registers (Q5). An email that is already a
  participant or invite is a no-op — the response is always `201`, so an
  interviewer cannot enumerate accounts (B2). Roles allowed here:
  `interviewer`, `candidate`, `observer` (`owner` is reserved for the creator).
- The creator is inserted as `owner` **in the same transaction**.
- Response `201 RoomDetail`; `Location: /v1/rooms/:id`.

#### `GET /v1/rooms?limit=20&cursor=...`

Returns rooms where the caller has a `room_participants` row, ordered
`id DESC` (UUIDv7 is time-ordered). Until step 2.6 reads go to the primary;
from step 2.6 reads are eventual (§8.6) and a stale list is acceptable.

```json
{
  "items": [{ "...": "RoomSummary" }],
  "next_cursor": "eyJjcmVhdGVkX2F0IjoiLi4uIiwiaWQiOiIuLi4ifQ"
}
```

`next_cursor` is `null` on the last page. Malformed cursor →
`400 validation_failed`. Limit outside `1..100` → `400 validation_failed`.

#### `GET /v1/rooms/:id`

Member only (owner included). Non-member and non-existent both return
`404 not_found`. Strong read from the primary so a just-created room is always
visible to its owner. Response `200 RoomDetail`.

#### `POST /v1/rooms/:id/join`

Member only. Implemented in step 4.2; the contract is fixed here.

```json
{
  "ticket": "<EdDSA JWT>",
  "expires_in": 30,
  "ws_url": "/ws/rooms/01935f6b-..."
}
```

- Room `ended` → `409 room_ended`.
- A successful join on a `scheduled` room transitions it to `live` in the same
  transaction (see §4).
- Ticket claims: `aud = "codexio-realtime"`, `sub`, `room_id`, `role` (room
  role), `jti`, `iat`, `exp` (30 s). Single use is enforced by `realtime` with
  Redis `SET ticket:<jti> NX EX 30`.

#### `POST /v1/rooms/:id/end` _(step 2.4 — requires outbox)_

Owner (any interviewer owner) or global admin. No body. Sets `status='ended'`,
`ended_at=now()`, `version=version+1`, and appends a `session.ended` outbox row
in the same transaction. Returns `200 RoomDetail`. Joins the join-ticket flow
at step 4.2.

- Already `ended` → `200` with current state, no write (idempotent).
- Non-member → `404 not_found`; member without permission → `403 forbidden`.

### 3.4 Access token

```json
{
  "iss": "https://codexio.local",
  "aud": "codexio-api",
  "sub": "<user uuid>",
  "role": "candidate",
  "jti": "<uuid>",
  "iat": 1796119200,
  "exp": 1796120100
}
```

- EdDSA (Ed25519), TTL 900 s (configurable 600–900; cap is 900 to match §14.3's
  10–15 min window), header `kid`.
- No email, name or other PII in the token.
- Every service verifies against JWKS; `api` verifies its own tokens too
  (defence in depth).
- An unknown `kid` triggers one JWKS refresh; still unknown → `401
  token_invalid`.

### 3.5 Error catalogue

All errors are RFC 9457 problem documents:

```json
{
  "type": "/problems/email-taken",
  "title": "Email already registered",
  "status": 409,
  "code": "email_taken",
  "detail": "An account with this email already exists.",
  "instance": "/v1/auth/register",
  "request_id": "01935f6c-..."
}
```

| `code` | HTTP | When |
|---|---|---|
| `validation_failed` | 400 | Zod failure; includes `errors: [{path, code, message}]` |
| `malformed_json` | 400 | Body is not valid JSON |
| `unauthorized` | 401 | Missing/invalid `Authorization` header |
| `token_expired` | 401 | Access token past `exp` |
| `token_invalid` | 401 | Bad signature, issuer, audience or `kid` |
| `invalid_credentials` | 401 | Login failure (unknown email or wrong password) |
| `refresh_invalid` | 401 | Missing, unknown or expired refresh token |
| `refresh_reused` | 401 | A rotated token was replayed; family revoked |
| `csrf_failed` | 403 | Refresh/logout without `X-Codexio-CSRF: 1` |
| `account_disabled` | 403 | Correct credentials on a disabled account |
| `forbidden` | 403 | Authenticated but not permitted (e.g. candidate ends room) |
| `not_found` | 404 | Unknown resource **or** resource the caller cannot see |
| `email_taken` | 409 | Register with an existing email |
| `problem_not_found` | 422 | `problem_id` does not exist |
| `room_ended` | 409 | Join an ended room |
| `invalid_transition` | 409 | Illegal room state transition |
| `version_conflict` | 409 | Optimistic concurrency conflict (later steps) |
| `payload_too_large` | 413 | Body above the cap |
| `unsupported_media_type` | 415 | Not `application/json` |
| `rate_limited` | 429 | Limit hit; includes `Retry-After` |
| `internal_error` | 500 | Unhandled; details never returned |
| `service_unavailable` | 503 | Dependency unavailable; includes `Retry-After` |

`detail` is stable, human-readable and contains no secrets, SQL or stack
traces. Unknown fields in problem documents are additive.

---

## 4. State machines

### 4.1 Room lifecycle

```mermaid
stateDiagram-v2
  [*] --> scheduled: POST /v1/rooms
  scheduled --> live: first successful join
  scheduled --> ended: owner/admin ends (cancel)
  live --> live: further joins
  live --> ended: owner/admin ends
  ended --> [*]
```

| From | Event | To | Guard | Side effects |
|---|---|---|---|---|
| — | create | `scheduled` | caller is interviewer/admin | owner participant row, audit, `version=1` |
| `scheduled` | member join | `live` | caller is a member | `started_at=now()`, `version+1` |
| `scheduled` | end | `ended` | owner or admin | `ended_at=now()`, `version+1`, `session.ended` outbox |
| `live` | member join | `live` | caller is a member | none |
| `live` | end | `ended` | owner or admin | `ended_at=now()`, `version+1`, `session.ended` outbox |
| `ended` | join | — | — | `409 room_ended` |
| `ended` | end | `ended` | owner or admin | none (idempotent `200`) |

Invariants: `started_at` is set once and never moves; `ended_at` is set exactly
when `status='ended'`; `status` never moves backwards; every write increments
`version`.

### 4.2 Participant lifecycle

`(room_id, user_id)` is a PK. A participant is added at room creation or by an
owner/admin (add/remove endpoint deferred, §12). `left_at` records a soft
leave; authorization checks require `left_at IS NULL`. Removing a participant
never deletes the row. The `owner` row cannot be removed while the room exists.

An invite for an email with no account lives in `api.room_invites`. When that
email registers (conversion lands with the invite endpoint in Phase 4, Q5),
registration consumes the invite into a `room_participants` row in the same
transaction; the invite row is kept with `consumed_at` set for audit. In Phase 1
pending invites are only visible in `RoomDetail` to the owner/admin.

### 4.3 Refresh-token lifecycle

```mermaid
stateDiagram-v2
  [*] --> active: login / register+login
  active --> rotated: refresh (rotated_at set)
  active --> revoked: logout / admin disable
  rotated --> reuse: old token presented again
  reuse --> revoked_family: mark family revoked
  active --> expired: expires_at < now()
```

Only a **rotated** token can trigger reuse detection. Presenting an expired or
unknown token is `refresh_invalid`, not `refresh_reused`.

---

## 5. Data model: DDL, indexes, migration order

### 5.1 Database roles (target, formalized in step 2.8)

| Role | Rights |
|---|---|
| `migrator` | DDL on schema `api`; owns the schema; used only by the migration runner |
| `api_rw` | `SELECT, INSERT, UPDATE, DELETE` on application tables; **no** `UPDATE/DELETE` on `audit_log` |
| `api_ro` | `SELECT` only |

The running service connects as `api_rw`; migrations run as `migrator`.
`citext` must be installed by a superuser once per cluster (see §12).

### 5.2 DDL

```sql
CREATE EXTENSION IF NOT EXISTS citext;
CREATE SCHEMA IF NOT EXISTS api;

CREATE TABLE api.users (
  id            uuid PRIMARY KEY,
  email         citext NOT NULL UNIQUE,
  password_hash text   NOT NULL,
  display_name  text   NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 80),
  role          text   NOT NULL CHECK (role IN ('interviewer','candidate','admin')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  disabled_at   timestamptz
);

CREATE TABLE api.refresh_token_families (
  id             uuid PRIMARY KEY,
  user_id        uuid NOT NULL REFERENCES api.users(id) ON DELETE CASCADE,
  expires_at     timestamptz NOT NULL,
  revoked_at     timestamptz,
  revoked_reason text CHECK (revoked_reason IN ('reuse_detected', 'logout', 'disabled')),
  CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL))
);

CREATE INDEX refresh_token_families_user_id_idx ON api.refresh_token_families (user_id);

CREATE TABLE api.refresh_tokens (
  token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),
  family_id  uuid NOT NULL REFERENCES api.refresh_token_families(id) ON DELETE CASCADE,
  rotated_at timestamptz
);

CREATE INDEX refresh_tokens_family_id_idx ON api.refresh_tokens (family_id);
CREATE UNIQUE INDEX refresh_tokens_one_current_per_family
  ON api.refresh_tokens (family_id) WHERE rotated_at IS NULL;

CREATE TABLE api.rooms (
  id          uuid PRIMARY KEY,
  title       text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  language    text NOT NULL CHECK (language IN ('python','javascript')),
  problem_id  uuid,  -- FK to api.problems added in Phase 6 migration
  status      text NOT NULL DEFAULT 'scheduled'
              CHECK (status IN ('scheduled','live','ended')),
  version     integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at  timestamptz NOT NULL DEFAULT now(),
  started_at  timestamptz,
  ended_at    timestamptz,
  CHECK ((status = 'ended') = (ended_at IS NOT NULL)),
  CHECK (started_at IS NULL OR ended_at IS NULL OR started_at <= ended_at)
);

CREATE TABLE api.room_participants (
  room_id   uuid NOT NULL REFERENCES api.rooms(id) ON DELETE CASCADE,
  user_id   uuid NOT NULL REFERENCES api.users(id) ON DELETE CASCADE,
  role      text NOT NULL CHECK (role IN ('owner','interviewer','candidate','observer')),
  added_at  timestamptz NOT NULL DEFAULT now(),  -- set at invite/creation time
  left_at   timestamptz,
  PRIMARY KEY (room_id, user_id)
);

-- Exactly one owner row per room.
CREATE UNIQUE INDEX room_participants_one_owner
  ON api.room_participants (room_id) WHERE role = 'owner';

CREATE TABLE api.room_invites (
  room_id     uuid NOT NULL REFERENCES api.rooms(id) ON DELETE CASCADE,
  email       citext NOT NULL,
  role        text NOT NULL CHECK (role IN ('interviewer','candidate','observer')),
  added_at    timestamptz NOT NULL DEFAULT now(),
  consumed_at timestamptz,   -- set when the invitee registers; row kept for audit
  PRIMARY KEY (room_id, email)
);

CREATE TABLE api.audit_log (
  id        bigserial PRIMARY KEY,
  actor_id  uuid REFERENCES api.users(id),
  action    text NOT NULL,
  entity    text NOT NULL,
  entity_id uuid,
  ip        inet,  -- personal data; retention 90 days per §15
  ts        timestamptz NOT NULL DEFAULT now(),
  meta      jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE api.outbox (
  id           bigserial PRIMARY KEY,
  stream       text NOT NULL,
  payload      jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);
```

Notes:

- `users.role` is the **global** role; `room_participants.role` is the
  **per-room** role. A global admin may act on any room (access is audited);
  otherwise the room role decides. This resolves the `observer` gap between
  §8.2 and §14.3 (open question Q1). See B3 note in §3.3 for the full
  authorization matrix.
- `citext` is a trusted extension since PG 13; the DB owner (migrator role)
  can install it without a superuser. Confirmed — closes Q2.
- `rooms.owner_id` is dropped; the owner is derived from the `owner` row in
  `room_participants`. The two cannot disagree.
- `problems` table and `problem_id` FK are deferred to Phase 6. Only `null`
  is valid in Phase 1; adding the column later is additive.
- No cross-schema foreign keys (§8.1): `realtime`, `trajectory` and
  `evaluation` reference these IDs by value only.

### 5.3 Indexes

| Table | Index | Query served |
|---|---|---|
| `users` | `UNIQUE (email)` (implicit) | login lookup, duplicate detection |
| `refresh_tokens` | `UNIQUE (token_hash)` | refresh lookup |
| `refresh_tokens` | `(family_id)`, unique current token per family | family lookup and single-use rotation |
| `refresh_token_families` | `(user_id)` | account lookup and cascading deletion |
| `rooms` | `(id) WHERE status='live'` | active-room lookups (§8.4) |
| `room_participants` | `(user_id, room_id)` | "my rooms" + authz checks |
| `room_participants` | `(room_id) WHERE role='owner'` (unique) | exactly one owner |
| `room_invites` | `(email)` | consume pending invites when a user registers |
| `audit_log` | BRIN `(ts)` | time-range scans |
| `audit_log` | `(actor_id, ts)` | per-actor review |
| `outbox` | `(id) WHERE published_at IS NULL` | relay polling |

The room-list query is a keyset join (cursor is the last `id` seen):

```sql
SELECT r.*, p.role AS my_role
FROM api.rooms r
JOIN api.room_participants p ON p.room_id = r.id
WHERE p.user_id = $1 AND p.left_at IS NULL
  AND r.id < $2   -- omitted on the first page; UUIDv7 preserves time order
ORDER BY r.id DESC
LIMIT $3;
```

Using `id` as the sole cursor key avoids the microsecond-truncation bug (B1)
where rows created in the same millisecond could be skipped with a
`(created_at, id)` cursor encoded at millisecond precision.

Every new index needs `EXPLAIN (ANALYZE, BUFFERS)` before/after in
`docs/benchmarks/` (§8.4). Step 1.11 benchmarks the `room_participants (user_id, room_id)` index at 100k rooms.

### 5.4 Migration order

| # | Migration | Contents |
|---|---|---|
| 0001 | `extensions_schema` | `citext`, `CREATE SCHEMA api` |
| 0002 | `users` | `api.users` (step 1.5) |
| 0003 | `refresh_tokens` | Refresh families and token hashes |
| 0004 | `rooms` | `api.rooms` + indexes |
| 0005 | `room_participants` | table, PK, owner unique index, lookup index |
| 0006 | `room_invites` | table, PK, `(email)` index |
| 0007 | `audit_log` | table, BRIN and actor indexes |
| 0008 | `outbox` | table + partial index |

Each migration has a tested `down` that drops only what it created, in reverse
dependency order. Step 1.5 ships 0001–0002; the rest land with the use case
that first needs them, never all at once.

---

## 6. Concurrency model

| Operation | Transaction | Race handled |
|---|---|---|
| Register | single `INSERT` | duplicate email → `23505` → `409 email_taken` |
| Login | read user, argon2 verify | disabled/renamed account re-checked after verify |
| Refresh | `BEGIN`; `SELECT … FOR UPDATE` on family; reread token state; rotate; `COMMIT` | two concurrent refreshes: one wins, the loser sees `rotated_at` → reuse path |
| Create room | `BEGIN`; insert room; insert owner; insert participants **or** `room_invites`; audit; `COMMIT` | duplicate email is a no-op (PK on both tables); any other failure rolls back the whole room |
| List rooms | single keyset query, replica | none; stale reads accepted |
| Get room | single query, primary | membership predicate in SQL |
| Join | `BEGIN`; `SELECT membership + room FOR UPDATE`; ticket; `UPDATE rooms` if scheduled; audit; `COMMIT` | concurrent joins: one performs the transition, others read `live` |
| End room | `UPDATE … WHERE id=$1 AND status <> 'ended' RETURNING *`; outbox; `COMMIT` | concurrent ends: one writes, the other returns current state |

- Default isolation is `READ COMMITTED`; `SELECT … FOR UPDATE` is used for
  refresh rotation (§8.5) and join (membership + room lock).
- Room writes are scoped to one aggregate; there are no cross-room
  transactions.
- Until step 2.6 there is no replica; all reads (including "eventual" list
  queries) go to the primary.
- `api` sets `statement_timeout` (default 5 s) and a bounded pool; a slow query
  fails as `503 service_unavailable` rather than exhausting connections.
- Optimistic concurrency via `rooms.version` becomes client-visible in Phase 2
  (update endpoint); the read model already exposes it.

**Deliberate strictness:** a client that races two refreshes (two tabs) revokes
its own family. This is the safe choice for reuse detection; a small grace
window is an open question (Q6).

---

## 7. Sequence diagrams

### 7.1 Register

```mermaid
sequenceDiagram
  autonumber
  participant C as Client
  participant A as api
  participant P as Postgres
  C->>A: POST /v1/auth/register (strict Zod)
  A->>A: validate role ∈ {interviewer, candidate}
  A->>P: SELECT user by lower(email)
  alt email exists
    P-->>A: row
    A-->>C: 409 email_taken
  else new
    A->>A: argon2id hash (m=19 MiB, t=2, p=1)
    A->>P: BEGIN; INSERT user; INSERT audit; COMMIT
    A-->>C: 201 User (no tokens)
  end
```

Failure paths: validation → 400 before any DB call; unique-index race → 23505
→ 409; DB down → 503 with `Retry-After`.

### 7.2 Login

```mermaid
sequenceDiagram
  autonumber
  participant C as Client
  participant A as api
  participant L as RateLimiter
  participant P as Postgres
  C->>A: POST /v1/auth/login
  A->>L: check per-IP and per-account buckets
  alt limited
    A-->>C: 429 rate_limited + Retry-After
  end
  A->>P: SELECT user by lower(email)
  A->>A: argon2id verify (or dummy verify if absent)
  alt invalid or disabled
    A->>P: INSERT audit (failed, email_hash only)
    A-->>C: 401 invalid_credentials / 403 account_disabled
  else valid
    A->>P: BEGIN; INSERT refresh token (family); COMMIT
    A->>A: sign EdDSA access JWT (15 min)
    A-->>C: 200 tokens + HttpOnly refresh cookie
  end
```

### 7.3 Refresh rotation and reuse detection

```mermaid
sequenceDiagram
  autonumber
  participant C as Client
  participant A as api
  participant P as Postgres
  C->>A: POST /v1/auth/refresh (cookie + X-Codexio-CSRF)
  A->>A: check CSRF header
  A->>P: BEGIN; lock family by token hash, read token state
  alt unknown, expired, or revoked family
    A-->>C: 401 refresh_invalid; clear cookie
  else rotated token in active family
    A->>P: mark family revoked for reuse
    A->>P: COMMIT; log reuse event
    A-->>C: 401 refresh_reused; clear cookie
  else active
    A->>P: mark old token rotated; INSERT new token
    A->>P: COMMIT
    A-->>C: 200 new access token + rotated cookie
  end
```

### 7.4 Create room and list rooms

```mermaid
sequenceDiagram
  autonumber
  participant C as Client
  participant A as api
  participant P as Postgres
  C->>A: POST /v1/rooms (Bearer)
  A->>A: RBAC: global role interviewer/admin
  A->>P: BEGIN; INSERT room; INSERT owner; INSERT participants or invites; audit; COMMIT
  A-->>C: 201 RoomDetail
  C->>A: GET /v1/rooms?limit=20
  A->>P: keyset query (primary until step 2.6)
  A-->>C: 200 {items, next_cursor}
```

Failure path: an invited email that does not resolve → a `room_invites` row;
the room is still created and the response is still `201`. A replica lag (from step 2.6) means a new
room may be missing from the list briefly; the detail endpoint is strong.

### 7.5 Join (ticket issuance)

```mermaid
sequenceDiagram
  autonumber
  participant C as Client
  participant A as api
  participant P as Postgres
  participant RT as realtime
  C->>A: POST /v1/rooms/:id/join (Bearer)
  A->>P: SELECT membership + room FOR UPDATE
  alt not a member
    A-->>C: 404 not_found
  else ended
    A-->>C: 409 room_ended
  else scheduled
    A->>P: UPDATE status='live', started_at=now(), version+1
  end
  A->>A: sign 30 s ticket (aud=codexio-realtime, jti)
  A-->>C: 200 {ticket, expires_in:30}
  C->>RT: first WS frame {t:"auth", ticket}
  RT->>RT: verify via JWKS; SET ticket:<jti> NX EX 30
```

### 7.6 End session

```mermaid
sequenceDiagram
  autonumber
  participant C as Client
  participant A as api
  participant P as Postgres
  C->>A: POST /v1/rooms/:id/end (Bearer)
  A->>A: RBAC: owner or global admin
  A->>P: BEGIN
  A->>P: UPDATE rooms SET status='ended' … WHERE status <> 'ended' RETURNING *
  alt row updated
    A->>P: INSERT outbox ('session.ended')
    A->>P: INSERT audit
  else already ended
    A->>P: SELECT current room
  end
  A->>P: COMMIT
  A-->>C: 200 RoomDetail
```

Failure path: outbox insert fails → the whole transaction rolls back, so a room
is never ended without its event. The outbox payload is
`{"schema_version":1,"room_id":"…","ended_at":"…"}` on stream `session.ended`
(consumer arrives in Phase 6).

---

## 8. Configuration reference

All variables are validated at boot with a strict Zod schema; a missing or
invalid value aborts startup with a list of `CODEXIO_*` names (never values).
Names follow the `CODEXIO_` prefix from `packages/config`.

| Variable | Default | Rule |
|---|---|---|
| `CODEXIO_NODE_ENV` | `development` | `development\|test\|production` |
| `CODEXIO_HOST` | `0.0.0.0` | valid host |
| `CODEXIO_PORT` | `3000` | integer 1–65535 |
| `CODEXIO_DATABASE_URL` | — | **required**; `postgres://` URL |
| `CODEXIO_REDIS_URL` | — | optional in Phase 1; required from step 2.4 (outbox relay) |
| `CODEXIO_AUDIT_PEPPER` | — | **required secret**; HMAC pepper for `email_hash` in audit metadata |
| `CODEXIO_JWT_PRIVATE_KEY_PEM` | — | **required secret**; Ed25519 PKCS#8 PEM (current key) |
| `CODEXIO_JWT_PUBLIC_KEY_PEM` | — | **required**; matching public key |
| `CODEXIO_JWT_KID` | — | **required**; e.g. `ed-2026-12` |
| `CODEXIO_JWT_PREV_PRIVATE_KEY_PEM` | — | optional; previous Ed25519 key during rotation |
| `CODEXIO_JWT_PREV_PUBLIC_KEY_PEM` | — | optional; previous public key |
| `CODEXIO_JWT_PREV_KID` | — | required when prev key vars are set |
| `CODEXIO_JWT_ISSUER` | `https://codexio.local` | URL |
| `CODEXIO_JWT_AUDIENCE` | `codexio-api` | non-empty |
| `CODEXIO_ACCESS_TOKEN_TTL_SECONDS` | `900` | 600–900 |
| `CODEXIO_REFRESH_TOKEN_TTL_SECONDS` | `2592000` | 3600–7776000 |
| `CODEXIO_REFRESH_COOKIE_NAME` | `codexio_refresh` | cookie-safe token |
| `CODEXIO_REFRESH_COOKIE_SECURE` | `true` | must be `false` only in dev/test |
| `CODEXIO_ARGON2_MEMORY_KIB` | `19456` | ≥ 19456 |
| `CODEXIO_ARGON2_TIME_COST` | `2` | ≥ 2 |
| `CODEXIO_ARGON2_PARALLELISM` | `1` | 1–4 |
| `CODEXIO_AUTH_RATE_LIMIT_IP_PER_MINUTE` | `20` | 1–1000 |
| `CODEXIO_AUTH_RATE_LIMIT_ACCOUNT_PER_15_MIN` | `5` | 1–100 |
| `CODEXIO_BODY_LIMIT_BYTES` | `65536` | 1024–1048576 |
| `CODEXIO_DB_POOL_MAX` | `10` | 1–50 |
| `CODEXIO_DB_STATEMENT_TIMEOUT_MS` | `5000` | 100–30000 |
| `CODEXIO_LOG_LEVEL` | `info` | pino level |
| `CODEXIO_TRUST_PROXY` | `false` | boolean; set to `true` only in Compose/production where the gateway is the sole upstream. Defaulting to `false` prevents `X-Forwarded-For` spoofing if `api` is ever reachable directly |
| `CODEXIO_OTEL_EXPORTER_OTLP_ENDPOINT` | unset | URL; tracing disabled when unset |

Access/refresh TTLs and argon2 parameters are security parameters: changing
them is an ADR-level decision once tokens exist in the wild.

---

## 9. Observability

**Spans** (OpenTelemetry, `traceparent` in/out per NFR-10):

| Span | Attributes |
|---|---|
| `http.server` | `http.method`, `http.route`, `http.status_code`, `request_id` |
| `auth.register` / `auth.login` / `auth.refresh` / `auth.logout` | `user.id` (when known), `auth.outcome` |
| `rooms.create` / `rooms.list` / `rooms.get` / `rooms.join` / `rooms.end` | `room.id`, `user.id`, `room.status` |
| `db.query` | `db.system=postgresql`, `db.operation` (no SQL text) |

**Metrics** (Prometheus, RED):

| Metric | Type | Labels |
|---|---|---|
| `api_http_request_duration_seconds` | histogram | `route`, `method`, `status` |
| `api_auth_attempts_total` | counter | `operation`, `outcome` (`success`, `invalid_credentials`, `disabled`, `reused`, `rate_limited`) |
| `api_refresh_reuse_detected_total` | counter | — |
| `api_room_state_transitions_total` | counter | `from`, `to` |
| `api_room_participants_total` | counter | `action` (`invited`, `joined`, `left`) |
| `api_room_invites_total` | counter | `action` (`created`, `consumed`) |
| `api_db_pool_connections` | gauge | `state` (`idle`, `used`, `waiting`) |

**Logs** (pino JSON): `ts, level, service="api", trace_id, span_id, request_id,
route, method, status, duration_ms, user_id, msg`. `user_id` is the UUID,
never the email. Redaction list: `req.headers.authorization`,
`req.headers.cookie`, `res.headers["set-cookie"]`, `password`,
`password_hash`, `token`, `ticket`.

**Alerts:** auth 5xx rate, `refresh_reuse_detected` spike, p95 above NFR-5,
429 ratio above baseline, DB pool waiters > 0 for 5 min.

**Security audit events** (append-only `audit_log`): `auth.register`,
`auth.login.succeeded`, `auth.login.failed`, `auth.refresh.reused`,
`auth.logout`, `room.created`, `room.participant.invited`, `room.ended`,
`room.admin_access`. Failed-login metadata stores `email_hash` (peppered
SHA-256) and IP, never the raw email.

---

## 10. Security notes (STRIDE, `api` scope)

Trust boundaries: TB1 internet → gateway, TB2 gateway → `api`, TB3 `api` →
Postgres/Redis (§14.1).

| Threat | Vector | Control |
|---|---|---|
| **Spoofing** | Credential stuffing, password spraying | argon2id, per-IP + per-account limits, generic `invalid_credentials`, audit, optional lockout open question (Q7) |
| **Spoofing** | Forged access token | EdDSA signature, `iss`/`aud`/`exp` checked, JWKS with `kid` rotation |
| **Spoofing** | Stolen refresh token replayed | rotation + family revocation on reuse, `HttpOnly; Secure; SameSite=Strict`, CSRF header, hashed at rest |
| **Tampering** | Mass assignment / injection | Zod `.strict()`, Kysely parameterized SQL, no dynamic SQL, DB constraints as a second line |
| **Tampering** | Client sets `role=admin` or `owner` | role allow-list at register; owner derived server-side; RBAC checked server-side |
| **Repudiation** | "I never created/ended that room" | append-only `audit_log`, signed commits, request IDs |
| **Info disclosure** | BOLA/IDOR on rooms | every query scoped by membership; non-member → 404 |
| **Info disclosure** | Password/token in logs | pino redaction list; problems never echo input |
| **Info disclosure** | Account enumeration | login generic errors; register `409` is unavoidable but rate-limited (residual risk) |
| **DoS** | Expensive argon2 calls | bounded cost, auth rate limits, body cap, `statement_timeout`, pool cap |
| **DoS** | Huge room list / cursor abuse | max page 100, cursor validation, keyset index |
| **EoP** | Candidate ends session or reads others' rooms | RBAC matrix §14.3, 404 for non-members, owner-only end |
| **EoP** | Refresh token from another session | family isolation; logout revokes only that family |

**Residual risks**

| Risk | Rationale / follow-up |
|---|---|
| Solo maintainer can read the DB | Accepted for Phase 1; least-privilege roles formalized in 2.8 |
| Register reveals whether an email exists | Needed for usable signup; mitigated by rate limits and audit |
| Strict refresh rotation logs out multi-tab races | Accepted security trade-off; grace window is Q6 |
| No email verification | Out of MVP scope; a mistyped email still creates an account (Q4) |
| No MFA | Out of MVP scope; revisit before public deployment |
| Disabling an account does not revoke an already-issued access token | It stays valid for at most one access-token TTL (15 min); Phase 9 admin disable also revokes refresh families |

---

## 11. Test plan (mapped to roadmap acceptance checks)

| Step | Acceptance check | Test |
|---|---|---|
| 1.0 | LLD merged; every endpoint has schemas + error codes; room state machine drawn | Review checklist below; contract review in PR |
| 1.1 | Boot fails clearly when `DATABASE_URL` is missing | Unit: `packages/config` schema with each required var removed; assert variable name in error |
| 1.2 | Logs have `service`, `request_id`; password redacted | Unit: pino redaction snapshot |
| 1.3 | `curl /healthz` → 200; SIGTERM drains in-flight requests | Integration: Fastify `inject` + spawn process, send SIGTERM during a slow handler |
| 1.4 | Stopping Postgres makes `/readyz` → 503 | Compose integration test |
| 1.5 | `\d api.users` shows constraints; down then up works | Migration integration: apply, inspect catalog, roll back, re-apply |
| 1.6 | Duplicate → 409; DB holds hash; SQL-injection payload stored literally | Integration: register twice; assert `password_hash` prefix `$argon2id$`; insert `'; DROP TABLE`-style display name and read it back |
| 1.7 | Token verifies against JWKS; expired token → 401 | Unit: sign/verify; integration: fetch JWKS, verify; fake clock past `exp` |
| 1.8 | Replaying an old refresh token revokes the family | Integration: rotate, replay old, assert descendants rejected and independent login valid and `401 refresh_reused` |
| 1.9 | 11th request/s → 429; headers present; api port not published | Gateway e2e via Compose |
| 1.10 | User B gets 404 on user A's room | Integration: two users, assert 404 on get/join/end |
| 1.11 | Plan changes from sequential to index scan at 100k rooms | Benchmark: `EXPLAIN (ANALYZE, BUFFERS)` before/after in `docs/benchmarks/` |
| 1.12 | CI fails on a deliberate breaking change | Contract: OpenAPI snapshot + `oasdiff` |
| §4 | Illegal transitions rejected | Unit: exhaustive table test over `(from, event)` |
| §3 | Problem documents validate against RFC 9457 shape | Contract: schema test for every error code |

Additional invariants tested:

- Room creation is atomic: a failed insert leaves neither room nor invite rows.
- An unknown invited email creates a `room_invites` row and still returns `201`;
  a duplicate invite is a no-op in both tables.
- Only one `owner` row per room (partial unique index).
- `status='ended'` implies `ended_at IS NOT NULL` (CHECK constraint).
- Non-member responses are identical except for `request_id` for "missing" and "not yours".
- Cursor pagination returns each room exactly once under 100k-room seed.
- Reject `alg:none`, any non-EdDSA algorithm, and an unknown `kid`.
- A room ticket must be rejected as an access token and vice versa (only `aud` separates them).
- Cookie flags (`HttpOnly`, `Secure`, `SameSite=Strict`) and the `X-Codexio-CSRF` header are present and enforced.

---

## 12. Open questions

| # | Question | Proposed answer | Decide by |
|---|---|---|---|
| Q1 | `users.role` CHECK lacks `observer`, but §14.3 has an observer role | Global role stays `interviewer\|candidate\|admin`; `observer` is a **room** role only (implemented above) | 1.10 |
| Q2 | `citext` needs a superuser to install in some environments | Trusted extension since PG 13; the DB owner (migrator role) can install it. Confirmed — closed. | 1.5 |
| Q3 | UUIDv7 library (`uuidv7`, `@uuid/…`) and monotonicity guarantee | Pick one in step 1.5; benchmark insert locality only if needed | 1.5 |
| Q4 | Email verification and password reset | Deferred out of MVP; rate-limit register and document the risk | Phase 7 hardening |
| Q5 | Participant add/remove after creation and invite conversion | No endpoint yet; add `POST/DELETE /v1/rooms/:id/participants` in Phase 4 and convert `room_invites` on registration | 4.0 |
| Q6 | Refresh grace window for concurrent tabs | Strict revoke first; add a ≤ 10 s grace only if real usage shows false positives | 1.8 |
| Q7 | Account lockout vs deliberate-lockout DoS | Prefer exponential backoff per account + IP limits over hard lockout | 1.7 |
| Q8 | Signing-key rotation procedure and overlap window | Two `kid`s in JWKS, old key kept ≥ max access-token TTL; document in ADR-0008 | 1.7 |
| Q9 | Should room tickets share the access-token key or use a separate key? | Same Ed25519 key, different `aud`; revisit if `realtime` is ever exposed to third parties | 4.2 |
| Q10 | Problem bank API and `problems.test_spec` shape | Deferred to Phase 6; `problem_id` is nullable until then | 6.0 |
| Q11 | Rate limiting before Redis exists | In-process token bucket in Phase 1; move to Redis `rl:<scope>:<id>` when `api` runs more than one replica | 2.4 |
| Q12 | Anyone may self-register as `interviewer` and create rooms | Accepted for the MVP (invite-only pilots); revisit before public launch or add admin approval | Phase 7 |
| Q13 | The "my rooms" keyset query sort order | `ORDER BY r.id DESC` is correct with UUIDv7; no additional index needed unless `EXPLAIN` at step 1.11 shows otherwise | 1.11 |

---

## Review checklist (step 1.0 acceptance)

- [x] Scope and responsibilities stated; out-of-scope list explicit
- [x] Module diagram, ports and dependency direction
- [x] Every endpoint in scope has request/response schemas and an error catalogue
- [x] Room state machine with allowed transitions and side effects
- [x] Complete DDL, indexes and migration order
- [x] Concurrency model including refresh rotation and room-end races
- [x] One sequence diagram per use case, with failure paths
- [x] Configuration reference with defaults and validation
- [x] Observability: spans, metrics, log fields, alerts, redaction
- [x] STRIDE notes and residual risks for this service
- [x] Test plan mapped to roadmap acceptance checks
- [x] Open questions with proposed answers and decision deadlines
