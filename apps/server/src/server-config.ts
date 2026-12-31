/** Settings only the running server needs; migrations and db:ping work without them. */
import { ConfigError, loadConfig } from "./config.js";
import type { Config } from "./config.js";

export interface ServerConfig extends Config {
  readonly jwtSecret: string;
}

export function loadServerConfig(
  env: Record<string, string | undefined> = process.env,
): ServerConfig {
  const jwtSecret = env["JWT_SECRET"] ?? "";
  if (jwtSecret.length < 32) {
    throw new ConfigError("JWT_SECRET must be set to at least 32 characters (apps/server/.env)");
  }
  return { ...loadConfig(env), jwtSecret };
}
