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
