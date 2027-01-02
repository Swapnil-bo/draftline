/**
 * One room per open document: its sockets and its SharedDocument. Once the document is loaded, each
 * frame is handled completely before the next, and updates leave in the order they were applied.
 */
import { DecodeError } from "@draftline/crdt";
import {
  CloseCode,
  ProtocolError,
  can,
  clientPresenceSchema,
  decodeFrame,
  decodeJson,
  encodeFrame,
  encodeJson,
} from "@draftline/shared";
import type { ClientPresence, ErrorCode, Frame } from "@draftline/shared";
import { WebSocket } from "ws";
import type { RawData } from "ws";
import type { Database } from "../db/client.js";
import { describeError } from "../http/errors.js";
import { deliver } from "../limits/backpressure.js";
import type { Limits } from "../limits/defaults.js";
import { BucketStore, documentBuckets, senderBuckets } from "../limits/buckets.js";
import type { DocumentBuckets, SenderBuckets } from "../limits/buckets.js";
import { TokenBucket } from "../limits/token-bucket.js";
import type { SyncSession } from "./authorize.js";
import type { Admission, Matches } from "./revocations.js";
import { SharedDocument } from "./shared-document.js";
import type { DocumentOptions, Edit } from "./shared-document.js";

interface Member {
  readonly socket: WebSocket;
  readonly session: SyncSession;
  /** Set by SYNC_STEP_1. Until then the socket has no base to apply broadcasts to. */
  synced: boolean;
  /** Set once we have decided to hang up: anything else it sends is ignored. */
  dropped: boolean;
  /** Frames that arrived while the document was still loading. */
  readonly backlog: [RawData, boolean][];
  readonly limits: Limits;
  /** Shared by all of one user's sockets on this document. */
  readonly budget: SenderBuckets;
  readonly syncs: TokenBucket;
  /** Extra room in the send buffer for a large sync response still on its way. */
  allowance: number;
  /** The last cursor announced, if any: null means "here, without a cursor". */
  cursor?: ClientPresence["cursor"];
}

interface Room {
  readonly members: Set<Member>;
  readonly budget: DocumentBuckets;
  /** Null until loaded. */
  document: SharedDocument | null;
  loading: Promise<void>;
}

const INTERNAL_ERROR = 1011;
/** The longest delay a Node timer can hold: about 24 days. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Calls `expire` at the given time. Returns how to cancel it. */
function at(time: number, expire: () => void): () => void {
  let timer: NodeJS.Timeout;
  const arm = (): void => {
    const left = time - Date.now();
    timer = setTimeout(left > MAX_TIMER_MS ? arm : expire, Math.min(left, MAX_TIMER_MS));
  };
  arm();
  return () => clearTimeout(timer);
}

/** Stop listening to it first, so that nothing it sends from now on counts. */
function cutOff(room: Room, member: Member, reason: string): void {
  member.dropped = true;
  sendError(member, "REVOKED", reason);
  member.socket.close(CloseCode.AccessRevoked, reason);
  leave(room, member);
}

/** `droppable` frames are skipped for a reader that is falling behind. */
function send(member: Member, bytes: Uint8Array, droppable = false): void {
  if (deliver(member, bytes, member.limits, droppable) === "terminated") member.dropped = true;
}

function sendError(member: Member, code: ErrorCode, message: string): void {
  send(member, encodeFrame({ type: "error", code, message }));
}

/** Say why, then hang up. */
function expel(
  room: Room,
  member: Member,
  code: ErrorCode,
  message: string,
  closeCode: number = CloseCode.BadFrame,
): void {
  member.dropped = true;
  sendError(member, code, message);
  member.socket.close(closeCode, code);
  leave(room, member);
}

const rateLimited = (room: Room, member: Member, message: string): void =>
  expel(room, member, "RATE_LIMITED", message, CloseCode.RateLimited);

function broadcast(room: Room, from: unknown, update: Uint8Array): void {
  const bytes = encodeFrame({ type: "update", update });
  for (const member of room.members) {
    if (member !== from && member.synced) send(member, bytes);
  }
}

/** Who the server says this is. Nothing here comes from the client except the cursor. */
function presenceFrame(member: Member, online: boolean): Uint8Array {
  const { clientId, userId, displayName } = member.session;
  const cursor = online ? (member.cursor ?? null) : null;
  const payload = encodeJson({ clientId, userId, displayName, online, cursor });
  return encodeFrame({ type: "awareness", payload });
}

function announce(room: Room, from: Member, online: boolean): void {
  const bytes = presenceFrame(from, online);
  for (const member of room.members) {
    // A lost departure would leave a ghost cursor, so only arrivals and moves are droppable.
    if (member !== from && member.synced && !member.dropped) send(member, bytes, online);
  }
}

/** Tell the others, once, that someone who was visible has gone. */
function leave(room: Room, member: Member): void {
  if (member.cursor === undefined) return;
  delete member.cursor;
  announce(room, member, false);
}

export type RoomOptions = DocumentOptions & { readonly limits: Limits };

export class RoomManager {
  readonly #rooms = new Map<string, Room>();
  readonly #db: Database;
  readonly #options: RoomOptions;
  /** Kept outside the rooms, so that reconnecting does not refill a budget. */
  readonly #senders = new BucketStore<SenderBuckets>();
  readonly #documents = new BucketStore<DocumentBuckets>();
  /** One list per upgrade in progress: the revocations that happened while it ran. */
  readonly #admissions = new Set<Matches[]>();

  constructor(db: Database, options: RoomOptions) {
    this.#db = db;
    this.#options = options;
  }

  join(socket: WebSocket, session: SyncSession): void {
    const id = session.documentId;
    const room = this.#open(id);
    const { limits } = this.#options;
    const fresh = () => senderBuckets(limits);
    // Strangers sharing a link must not use up one another's budget.
    const budget =
      session.userId === null ? fresh() : this.#senders.get(`${id}:${session.userId}`, fresh);
    const member: Member = {
      socket,
      session,
      synced: false,
      dropped: false,
      backlog: [],
      limits,
      budget,
      syncs: new TokenBucket(limits.syncs),
      allowance: 0,
    };
    room.members.add(member);
    const { expiresAt } = session;
    const cancel = expiresAt === null ? null : at(expiresAt, () => cutOff(room, member, "expired"));
    socket.on("close", () => {
      cancel?.();
      room.members.delete(member);
      leave(room, member);
      if (room.members.size > 0 || !room.document) return;
      if (room.document.idle) this.#evict(id, room);
      else void room.document.flush(); // it will report idle, and be evicted then
    });
    socket.on("message", (data: RawData, isBinary: boolean) => {
      if (room.document) this.#handle(room, member, data, isBinary);
      else member.backlog.push([data, isBinary]);
    });
  }

  /** Disconnect every open socket whose access has ended, before returning. */
  revoke(matches: Matches, reason: string): void {
    for (const missed of this.#admissions) missed.push(matches);
    for (const room of this.#rooms.values()) {
      for (const member of room.members) {
        if (!member.dropped && matches(member.session)) cutOff(room, member, reason);
      }
    }
  }

  admission(): Admission {
    const missed: Matches[] = [];
    this.#admissions.add(missed);
    return {
      allows: (session) => !missed.some((matches) => matches(session)),
      release: () => void this.#admissions.delete(missed),
    };
  }

  /** Write everything still queued. Call after the sockets have closed. */
  async close(): Promise<void> {
    await Promise.all(
      [...this.#rooms.values()].map(async (room) => {
        await room.loading;
        await room.document?.drain();
      }),
    );
    this.#rooms.clear();
  }

  #open(id: string): Room {
    const existing = this.#rooms.get(id);
    if (existing) return existing;
    const budget = this.#documents.get(id, () => documentBuckets(this.#options.limits));
    const room: Room = { members: new Set(), budget, document: null, loading: Promise.resolve() };
    this.#rooms.set(id, room);
    room.loading = this.#load(id, room);
    return room;
  }

  async #load(id: string, room: Room): Promise<void> {
    try {
      room.document = await SharedDocument.load(this.#db, id, this.#options, {
        saved: (edit: Edit) => broadcast(room, edit.from, edit.payload),
        idle: () => this.#evict(id, room),
        gone: () => this.#abandon(id, room, CloseCode.AccessRevoked, "document deleted"),
      });
    } catch (error) {
      this.#options.log(`could not load document ${id}: ${describeError(error)}`);
      this.#abandon(id, room, INTERNAL_ERROR, "could not load");
      return;
    }
    if (!room.document) {
      this.#abandon(id, room, CloseCode.AccessRevoked, "document deleted");
      return;
    }
    for (const member of room.members) {
      for (const [data, isBinary] of member.backlog.splice(0)) {
        this.#handle(room, member, data, isBinary);
      }
    }
    this.#evict(id, room); // everyone may have left while we were loading
  }

  /** Forget a room nobody is using and that has nothing left to write. */
  #evict(id: string, room: Room): void {
    if (room.members.size > 0 || (room.document && !room.document.idle)) return;
    if (this.#rooms.get(id) === room) this.#rooms.delete(id);
  }

  #abandon(id: string, room: Room, code: number, reason: string): void {
    for (const member of room.members) {
      member.dropped = true;
      member.socket.close(code, reason);
    }
    if (this.#rooms.get(id) === room) this.#rooms.delete(id);
  }

  #handle(room: Room, member: Member, data: RawData, isBinary: boolean): void {
    if (member.dropped) return;
    try {
      if (!isBinary) throw new ProtocolError("frames must be binary");
      this.#receive(room, member, decodeFrame(data as Buffer));
    } catch (error) {
      if (error instanceof ProtocolError || error instanceof DecodeError) {
        expel(room, member, "BAD_FRAME", "unreadable frame");
        return;
      }
      this.#options.log(`sync frame failed: ${describeError(error)}`);
      member.dropped = true;
      member.socket.close(INTERNAL_ERROR, "internal error");
    }
  }

  #receive(room: Room, member: Member, frame: Frame): void {
    switch (frame.type) {
      case "sync-step-1": {
        if (!member.syncs.take()) return rateLimited(room, member, "too many sync requests");
        const { saved } = room.document!; // only what is on disk
        const update = saved.encodeStateAsUpdate(frame.stateVector);
        const stateVector = saved.encodeStateVector();
        const { clientId } = member.session;
        const reply = encodeFrame({ type: "sync-step-2", clientId, stateVector, update });
        send(member, reply);
        member.allowance = reply.length;
        member.synced = true;
        for (const other of room.members) {
          if (other !== member && other.cursor !== undefined) {
            send(member, presenceFrame(other, true), true);
          }
        }
        return;
      }
      case "update":
        this.#update(room, member, frame.update);
        return;
      case "awareness":
        this.#awareness(room, member, frame.payload);
        return;
      default:
        throw new ProtocolError(`a client may not send ${frame.type}`);
    }
  }

  /** Presence may be dropped freely; it is the only thing that may. */
  #awareness(room: Room, member: Member, payload: Uint8Array): void {
    if (!member.budget.awareness.take() || !room.budget.awareness.take()) return;
    const { cursor } = decodeJson(payload, clientPresenceSchema);
    // Readers all have client id 0, so others could not tell them apart.
    if (member.session.clientId === 0) return;
    member.cursor = cursor;
    announce(room, member, true);
  }

  #update(room: Room, member: Member, update: Uint8Array): void {
    const { budget } = member;
    const within =
      budget.updates.take() && budget.bytes.take(update.length) && room.budget.updates.take();
    if (!within) return rateLimited(room, member, "too many updates");
    // The database is not keeping up: stop accepting what we may not be able to save.
    if (room.document!.backlog >= this.#options.limits.maxUnsaved) {
      return rateLimited(room, member, "the server cannot save right now");
    }
    if (!can(member.session.role, "edit")) {
      sendError(member, "PERMISSION_DENIED", "your role cannot edit this document");
      return;
    }
    const document = room.document!;
    const doc = document.live;
    const before = doc.encodeStateVector();
    const length = doc.length;
    // maxPending 0: a well-behaved client on an ordered socket never depends on anything the
    // server lacks. Holding such operations would hide them from people who join later.
    const result = doc.applyUntrustedUpdate(update, {
      allowedClients: member.session.ownedClients,
      maxPending: 0,
    });
    // A resync repeats old deletions. Inserts move the state vector and deletes shorten the text,
    // so if neither happened there is nothing to save.
    const changed = doc.length !== length || Buffer.compare(before, doc.encodeStateVector()) !== 0;
    if (changed) {
      document.submit({
        clientId: member.session.clientId,
        // Never store or pass on the original bytes if part of them was refused.
        payload: result.rejected === 0 ? update : doc.encodeStateAsUpdate(before),
        ops: result.applied,
        from: member,
      });
    }
    if (result.rejected > 0) {
      this.#options.log(`sync update refused: ${result.reason}`);
      expel(room, member, "INVALID_UPDATE", "update refused");
    }
  }
}
