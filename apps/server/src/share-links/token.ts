/** Share tokens are 256 random bits, so a fast hash is enough to store them safely. */
import { createHash, randomBytes } from "node:crypto";

export const newShareToken = (): string => randomBytes(32).toString("base64url");

export const hashShareToken = (token: string): string =>
  createHash("sha256").update(token).digest("hex");
