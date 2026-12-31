/** Signed access tokens: JWT, HS256. `tv` is compared with users.token_version on every use. */
import { jwtVerify, SignJWT } from "jose";

const ALGORITHM = "HS256";
const ISSUER = "draftline";
const AUDIENCE = "draftline-api";
export const TOKEN_TTL_SECONDS = 24 * 60 * 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface TokenClaims {
  readonly userId: string;
  readonly tokenVersion: number;
}

export interface Tokens {
  sign(claims: TokenClaims): Promise<string>;
  /** Null for anything forged, expired or malformed. */
  verify(token: string): Promise<TokenClaims | null>;
}

export function createTokens(secret: string): Tokens {
  const key = new TextEncoder().encode(secret);
  return {
    sign: ({ userId, tokenVersion }) =>
      new SignJWT({ tv: tokenVersion })
        .setProtectedHeader({ alg: ALGORITHM })
        .setSubject(userId)
        .setIssuer(ISSUER)
        .setAudience(AUDIENCE)
        .setIssuedAt()
        .setExpirationTime(Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS)
        .sign(key),
    async verify(token) {
      try {
        const { payload } = await jwtVerify(token, key, {
          algorithms: [ALGORITHM],
          issuer: ISSUER,
          audience: AUDIENCE,
          requiredClaims: ["sub", "exp"],
        });
        const { sub, tv } = payload;
        if (!sub || !UUID.test(sub) || typeof tv !== "number" || !Number.isInteger(tv)) return null;
        return { userId: sub, tokenVersion: tv };
      } catch {
        return null;
      }
    },
  };
}
