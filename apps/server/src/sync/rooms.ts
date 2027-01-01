/**
 * One room per open document: the server's replica and the sockets editing it. Everything here is
 * synchronous, so each frame is handled completely before the next and updates leave in the order
 * they were applied. Documents live only in memory until persistence arrives (Part 9).
 */
import { DecodeError, RgaDocument } from "@draftline/crdt";
import { CloseCode, ProtocolError, can, decodeFrame, encodeFrame } from "@draftline/shared";
import type { ErrorCode, Frame } from "@draftline/shared";
import { WebSocket } from "ws";
import type { RawData } from "ws";
import type { SyncSession } from "./authorize.js";

interface Member {
  readonly socket: WebSocket;
  readonly session: SyncSession;
  /** Set by SYNC_STEP_1. Until then the socket has no base to apply broadcasts to. */
  synced: boolean;
}

interface Room {
  /** The server's replica. Id 0 never writes. */
  readonly doc: RgaDocument;
  readonly members: Set<Member>;
}

const INTERNAL_ERROR = 1011;

function send(member: Member, bytes: Uint8Array): void {
  if (member.socket.readyState === WebSocket.OPEN) member.socket.send(bytes);
}

function sendError(member: Member, code: ErrorCode, message: string): void {
  send(member, encodeFrame({ type: "error", code, message }));
}

/** Say why, then hang up. */
function expel(member: Member, code: ErrorCode, message: string): void {
  sendError(member, code, message);
  member.socket.close(CloseCode.BadFrame, code);
}

function broadcast(room: Room, from: Member, update: Uint8Array): void {
  const bytes = encodeFrame({ type: "update", update });
  for (const member of room.members) {
    if (member !== from && member.synced) send(member, bytes);
  }
}

export class RoomManager {
  readonly #rooms = new Map<string, Room>();
  readonly #log: (line: string) => void;

  constructor(log: (line: string) => void) {
    this.#log = log;
  }

  join(socket: WebSocket, session: SyncSession): void {
    const room = this.#open(session.documentId);
    const member: Member = { socket, session, synced: false };
    room.members.add(member);
    socket.on("close", () => room.members.delete(member));
    socket.on("message", (data: RawData, isBinary: boolean) => {
      // Frames can still arrive after we have decided to close: ignore them.
      if (socket.readyState !== WebSocket.OPEN) return;
      try {
        if (!isBinary) throw new ProtocolError("frames must be binary");
        this.#receive(room, member, decodeFrame(data as Buffer));
      } catch (error) {
        if (error instanceof ProtocolError || error instanceof DecodeError) {
          expel(member, "BAD_FRAME", "unreadable frame");
          return;
        }
        this.#log(
          `sync frame failed: ${error instanceof Error ? error.message : "non-error thrown"}`,
        );
        socket.close(INTERNAL_ERROR, "internal error");
      }
    });
  }

  /** Rooms stay until restart: evicting one now would throw its edits away. */
  #open(documentId: string): Room {
    let room = this.#rooms.get(documentId);
    if (room === undefined) {
      room = { doc: new RgaDocument(0), members: new Set() };
      this.#rooms.set(documentId, room);
    }
    return room;
  }

  #receive(room: Room, member: Member, frame: Frame): void {
    switch (frame.type) {
      case "sync-step-1": {
        const update = room.doc.encodeStateAsUpdate(frame.stateVector);
        const stateVector = room.doc.encodeStateVector();
        const { clientId } = member.session;
        send(member, encodeFrame({ type: "sync-step-2", clientId, stateVector, update }));
        member.synced = true;
        return;
      }
      case "update":
        this.#update(room, member, frame.update);
        return;
      case "awareness":
        return; // presence arrives in Part 11; these are safe to drop
      default:
        throw new ProtocolError(`a client may not send ${frame.type}`);
    }
  }

  #update(room: Room, member: Member, update: Uint8Array): void {
    if (!can(member.session.role, "edit")) {
      sendError(member, "PERMISSION_DENIED", "your role cannot edit this document");
      return;
    }
    const before = room.doc.encodeStateVector();
    // maxPending 0: a well-behaved client on an ordered socket never depends on anything the
    // server lacks. Holding such operations would hide them from people who join later.
    const result = room.doc.applyUntrustedUpdate(update, {
      allowedClients: member.session.ownedClients,
      maxPending: 0,
    });
    if (result.rejected === 0) {
      if (result.applied > 0) broadcast(room, member, update);
      return;
    }
    // Pass on only what was accepted, never the original bytes.
    if (result.applied > 0) broadcast(room, member, room.doc.encodeStateAsUpdate(before));
    this.#log(`sync update refused: ${result.reason}`);
    expel(member, "INVALID_UPDATE", "update refused");
  }
}
