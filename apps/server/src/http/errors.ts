/** Every failure leaves the server as {error:{code,message}}. */
import type { FastifyInstance } from "fastify";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

interface Schema<T> {
  safeParse(
    value: unknown,
  ):
    | { success: true; data: T }
    | { success: false; error: { issues: readonly { path: PropertyKey[]; message: string }[] } };
}

export function parseBody<T>(schema: Schema<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (result.success) return result.data;
  const message = result.error.issues
    .map((issue) => `${issue.path.map(String).join(".") || "body"}: ${issue.message}`)
    .join("; ");
  throw new ApiError(400, "invalid_request", message);
}

const body = (code: string, message: string) => ({ error: { code, message } });

/** Database errors carry the query parameters (emails, password hashes): log only the cause. */
export function describeError(error: unknown): string {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  if (!(cause instanceof Error)) return "non-error thrown";
  if (cause.message.startsWith("Failed query")) return "database query failed";
  return `${cause.name}: ${cause.message}`;
}

export function installErrorHandlers(app: FastifyInstance, log: (line: string) => void): void {
  app.setNotFoundHandler((_request, reply) =>
    reply.code(404).send(body("not_found", "No such route")),
  );
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ApiError) {
      return reply.code(error.status).send(body(error.code, error.message));
    }
    const { statusCode, cause } = error as { statusCode?: number; cause?: { code?: string } };
    // PostgreSQL cannot store a NUL character in text.
    if (cause?.code === "22021") {
      return reply.code(400).send(body("invalid_request", "Text contains an invalid character"));
    }
    // Fastify's own refusals: bad JSON, body too large, unsupported content type.
    if (statusCode !== undefined && statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send(body("invalid_request", (error as Error).message));
    }
    log(`${request.method} ${request.routeOptions.url ?? "?"}: ${describeError(error)}`);
    return reply.code(500).send(body("internal", "Something went wrong"));
  });
}
