/**
 * Browsers cannot set an Authorization header on a WebSocket, and tokens in URLs end up in logs,
 * so the credential travels in Sec-WebSocket-Protocol:  "draftline.v1, bearer.<jwt>"  or
 * "draftline.v1, share.<token>". The server answers with "draftline.v1" only, never the token.
 */
export const SUBPROTOCOL = "draftline.v1";

export interface SocketCredential {
  readonly kind: "bearer" | "share";
  readonly token: string;
}

/** JWTs and share tokens are base64url segments, optionally joined by dots. */
const TOKEN = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;
const MAX_TOKEN_LENGTH = 4096;

export function socketProtocols(credential: SocketCredential): string[] {
  return [SUBPROTOCOL, `${credential.kind}.${credential.token}`];
}

/** Parse the request header; null unless it holds our protocol and exactly one credential. */
export function parseSocketProtocols(header: string | undefined): SocketCredential | null {
  const offered = (header ?? "").split(",").map((part) => part.trim());
  if (!offered.includes(SUBPROTOCOL)) return null;

  const credentials: SocketCredential[] = [];
  for (const part of offered) {
    const dot = part.indexOf(".");
    const kind = part.slice(0, dot);
    if (kind !== "bearer" && kind !== "share") continue;
    const token = part.slice(dot + 1);
    if (token.length > MAX_TOKEN_LENGTH || !TOKEN.test(token)) return null;
    credentials.push({ kind, token });
  }
  return credentials.length === 1 ? (credentials[0] ?? null) : null;
}
