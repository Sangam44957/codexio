import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';

import { SignJWT, jwtVerify } from 'jose';
import { z } from 'zod';

export const ACCESS_TOKEN_TTL_SECONDS = 900;

const ISSUER = 'codexio';
const ACCESS_AUDIENCE = 'codexio-access';
const ALGORITHM = 'EdDSA';

export type UserRole = 'interviewer' | 'candidate' | 'admin';

export interface AccessTokenClaims {
  readonly sub: string;
  readonly email: string;
  readonly role: UserRole;
}

export interface PublicJwk {
  readonly kty: 'OKP';
  readonly crv: 'Ed25519';
  readonly x: string;
  readonly kid: string;
  readonly use: 'sig';
  readonly alg: 'EdDSA';
}

export interface AccessTokenService {
  jwks(): { keys: readonly PublicJwk[] };
  signAccess(claims: AccessTokenClaims, issuedAt?: Date): Promise<string>;
  verifyAccess(token: string): Promise<AccessTokenClaims>;
}

const claimsSchema = z.object({
  sub: z.string().min(1),
  email: z.string().min(1),
  role: z.enum(['interviewer', 'candidate', 'admin']),
});

/**
 * Ed25519 access-token signer. Keys are generated in memory, so a restart
 * invalidates outstanding access tokens; durable key management is a later
 * operational concern (ADR-0008).
 */
export function createAccessTokenService(options: { now?: () => Date } = {}): AccessTokenService {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const exported = publicKey.export({ format: 'jwk' });
  if (exported.kty !== 'OKP' || exported.crv !== 'Ed25519' || typeof exported.x !== 'string') {
    throw new Error('Unexpected Ed25519 public key export');
  }

  const kid = `ed-${createHash('sha256').update(exported.x).digest('base64url').slice(0, 16)}`;
  const publicJwk: PublicJwk = {
    kty: 'OKP',
    crv: 'Ed25519',
    x: exported.x,
    kid,
    use: 'sig',
    alg: 'EdDSA',
  };
  const now = options.now ?? (() => new Date());

  return {
    jwks() {
      return { keys: [publicJwk] };
    },

    async signAccess(claims, issuedAt = now()) {
      const seconds = Math.floor(issuedAt.getTime() / 1000);
      return new SignJWT({ email: claims.email, role: claims.role })
        .setProtectedHeader({ alg: ALGORITHM, kid })
        .setSubject(claims.sub)
        .setIssuer(ISSUER)
        .setAudience(ACCESS_AUDIENCE)
        .setIssuedAt(seconds)
        .setJti(randomUUID())
        .setExpirationTime(seconds + ACCESS_TOKEN_TTL_SECONDS)
        .sign(privateKey);
    },

    async verifyAccess(token) {
      const { payload, protectedHeader } = await jwtVerify(token, publicKey, {
        algorithms: [ALGORITHM],
        issuer: ISSUER,
        audience: ACCESS_AUDIENCE,
        currentDate: now(),
      });

      if (protectedHeader.kid !== kid) {
        throw new Error('Access token key id is unknown');
      }

      const parsed = claimsSchema.safeParse(payload);
      if (!parsed.success) {
        throw new Error('Access token claims are invalid');
      }
      return parsed.data;
    },
  };
}

export function isExpiredTokenError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ERR_JWT_EXPIRED'
  );
}
