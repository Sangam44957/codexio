import { createHash, randomBytes } from 'node:crypto';

import type { Pool, PoolClient } from 'pg';
import { uuidv7 } from 'uuidv7';

import type { AccessTokenClaims, AccessTokenService } from './jwt.js';

interface SessionRow extends AccessTokenClaims {
  family_id: string;
  max_age: number;
  rotated_at: Date | null;
  disabled_at: Date | null;
}

type Rotation =
  | { status: 'invalid' | 'reused' }
  | { status: 'rotated'; accessToken: string; refreshToken: string; maxAge: number };

function newToken(): string {
  return randomBytes(32).toString('base64url');
}

function hashToken(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

export async function startRefreshSession(
  pool: Pool,
  userId: string,
  verifiedPasswordHash: string,
  ttlSeconds: number,
): Promise<string | undefined> {
  const token = newToken();
  const { rows } = await pool.query(
    `WITH family AS (
       INSERT INTO api.refresh_token_families (id, user_id, expires_at)
       SELECT $1, id, statement_timestamp() + make_interval(secs => $3)
       FROM api.users
       WHERE id = $2 AND password_hash = $5 AND disabled_at IS NULL
       FOR SHARE
       RETURNING id
     )
     INSERT INTO api.refresh_tokens (token_hash, family_id)
     SELECT $4, id FROM family
     RETURNING family_id`,
    [uuidv7(), userId, ttlSeconds, hashToken(token), verifiedPasswordHash],
  );

  return rows.length === 0 ? undefined : token;
}

async function withActiveFamily<T>(
  pool: Pool,
  token: string,
  operation: (client: PoolClient, session: SessionRow, digest: Buffer) => Promise<T>,
): Promise<T | undefined> {
  const client = await pool.connect();
  const digest = hashToken(token);
  let destroyClient = false;

  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const lock = await client.query(
      `SELECT family.id
       FROM api.refresh_tokens AS token
       JOIN api.refresh_token_families AS family ON family.id = token.family_id
       WHERE token.token_hash = $1
       FOR UPDATE OF family`,
      [digest],
    );
    let result: T | undefined;
    if (lock.rows.length > 0) {
      // Read again after locking so a waiter sees rotations committed by the previous holder.
      const { rows } = await client.query<SessionRow>(
        `SELECT family.id AS family_id, account.id AS sub, account.email, account.role,
                account.disabled_at, token.rotated_at,
                ceil(extract(epoch FROM family.expires_at - statement_timestamp()))::int AS max_age
         FROM api.refresh_tokens AS token
         JOIN api.refresh_token_families AS family ON family.id = token.family_id
         JOIN api.users AS account ON account.id = family.user_id
         WHERE token.token_hash = $1 AND family.revoked_at IS NULL
           AND family.expires_at > statement_timestamp()`,
        [digest],
      );
      const session = rows[0];
      if (session !== undefined) {
        result = await operation(client, session, digest);
      }
    }
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      destroyClient = true;
    }
    throw error;
  } finally {
    client.release(destroyClient);
  }
}

async function revokeFamily(
  client: PoolClient,
  familyId: string,
  reason: 'reuse_detected' | 'logout' | 'disabled',
): Promise<void> {
  await client.query(
    `UPDATE api.refresh_token_families
     SET revoked_at = statement_timestamp(), revoked_reason = $2 WHERE id = $1`,
    [familyId, reason],
  );
}

export async function rotateRefreshSession(
  pool: Pool,
  token: string,
  signer: AccessTokenService,
): Promise<Rotation> {
  const result = await withActiveFamily<Rotation>(pool, token, async (client, session, digest) => {
    if (session.rotated_at !== null) {
      await revokeFamily(client, session.family_id, 'reuse_detected');
      return { status: 'reused' };
    }
    if (session.disabled_at !== null) {
      await revokeFamily(client, session.family_id, 'disabled');
      return { status: 'invalid' };
    }

    const { sub, email, role } = session;
    const accessToken = await signer.signAccess({ sub, email, role });
    const refreshToken = newToken();
    await client.query(
      'UPDATE api.refresh_tokens SET rotated_at = statement_timestamp() WHERE token_hash = $1',
      [digest],
    );
    await client.query('INSERT INTO api.refresh_tokens (token_hash, family_id) VALUES ($1, $2)', [
      hashToken(refreshToken),
      session.family_id,
    ]);
    return { status: 'rotated', accessToken, refreshToken, maxAge: session.max_age };
  });
  return result ?? { status: 'invalid' };
}

export async function endRefreshSession(pool: Pool, token: string): Promise<void> {
  await withActiveFamily(pool, token, (client, session) =>
    revokeFamily(client, session.family_id, 'logout'),
  );
}
