/** WebSocket endpoint /sync/:docId. Nothing is upgraded until the caller has been authorized. */
import { STATUS_CODES } from "node:http";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { FastifyInstance } from "fastify";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";
import { CloseCode, MAX_CLIENT_FRAME_BYTES, SUBPROTOCOL } from "@draftline/shared";
import type { Tokens } from "../auth/tokens.js";
import type { Database } from "../db/client.js";
import { describeError } from "../http/errors.js";
import { authorizeSocket } from "./authorize.js";
import type { SyncSession } from "./authorize.js";
import type { Admission } from "./revocations.js";

export type ConnectionHandler = (socket: WebSocket, session: SyncSession) => void;

const PATH = /^\/sync\/([^/?#]+)$/;
/** How long a client gets to answer a close frame at shutdown before the socket is cut. */
const CLOSE_GRACE_MS = 1000;

export interface SyncDependencies {
  readonly db: Database;
  readonly tokens: Tokens;
  readonly onConnection: ConnectionHandler;
  readonly admission: () => Admission;
  readonly log: (line: string) => void;
}

function refuse(socket: Duplex, status: number): void {
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  );
}

export function registerSyncUpgrade(
  app: FastifyInstance,
  { db, tokens, onConnection, admission, log }: SyncDependencies,
): void {
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_CLIENT_FRAME_BYTES,
    perMessageDeflate: false,
    // Answer with the protocol name only, never the credential that came with it.
    handleProtocols: () => SUBPROTOCOL,
  });
  let closing = false;

  async function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const documentId = PATH.exec(request.url ?? "")?.[1];
    if (documentId === undefined) return refuse(socket, 404);
    const header = request.headers["sec-websocket-protocol"];
    const pending = admission();
    try {
      const decision = await authorizeSocket(db, tokens, documentId, header);
      if (closing) return refuse(socket, 503);
      if (!decision.ok) return refuse(socket, decision.status);
      // Access changed while we were looking: the client should simply try again.
      if (!pending.allows(decision.session)) return refuse(socket, 503);
      sockets.handleUpgrade(request, socket, head, (webSocket) => {
        // Without a listener, a protocol violation would crash the process. ws closes the socket.
        webSocket.on("error", () => {});
        onConnection(webSocket, decision.session);
      });
    } finally {
      pending.release();
    }
  }

  app.server.on("upgrade", (request, socket, head) => {
    socket.on("error", () => socket.destroy()); // the peer may vanish while we query
    upgrade(request, socket, head).catch((error: unknown) => {
      log(`sync upgrade failed: ${describeError(error)}`);
      refuse(socket, 500);
    });
  });

  // The HTTP server does not close upgraded sockets itself, and would wait for them forever.
  app.addHook("preClose", async () => {
    closing = true;
    await Promise.all(
      [...sockets.clients].map(
        (client) =>
          new Promise<void>((resolve) => {
            const timer = setTimeout(() => client.terminate(), CLOSE_GRACE_MS);
            client.once("close", () => {
              clearTimeout(timer);
              resolve();
            });
            client.close(CloseCode.GoingAway, "server shutting down");
          }),
      ),
    );
  });
}
