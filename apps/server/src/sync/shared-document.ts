/**
 * A document being edited. Edits are validated against `live`, written in batches, and only then
 * applied to `saved` and announced. Nobody is ever shown text that a crash could take back.
 */
import { RgaDocument } from "@draftline/crdt";
import type { Database } from "../db/client.js";
import { describeError } from "../http/errors.js";
import { appendUpdates, loadDocument, saveSnapshot } from "./store.js";
import type { StoredDocument, StoredUpdate } from "./store.js";

export const FLUSH_MS = 50;
const RETRY_MS = 500;
/** Rows per write, well inside PostgreSQL's limit on query parameters. */
const MAX_BATCH = 1000;
const FOREIGN_KEY_VIOLATION = "23503";

export interface Edit extends StoredUpdate {
  /** How many operations it carried, which is what snapshots are counted in. */
  readonly ops: number;
  /** Who sent it, so it is not echoed back. */
  readonly from: unknown;
}

export interface DocumentEvents {
  /** The edit is on disk: safe to show to others. */
  saved(edit: Edit): void;
  /** Nothing left to write. */
  idle(): void;
  /** The document was deleted underneath us. */
  gone(): void;
}

export interface DocumentOptions {
  readonly snapshotEvery: number;
  readonly log: (line: string) => void;
}

export class SharedDocument {
  readonly live: RgaDocument;
  readonly saved: RgaDocument;
  readonly #db: Database;
  readonly #id: string;
  readonly #options: DocumentOptions;
  readonly #events: DocumentEvents;
  readonly #queue: Edit[] = [];
  #timer: NodeJS.Timeout | null = null;
  #writing: Promise<boolean> | null = null;
  #lastSeq: number;
  #opsSinceSnapshot: number;

  private constructor(
    db: Database,
    id: string,
    stored: StoredDocument,
    options: DocumentOptions,
    events: DocumentEvents,
  ) {
    this.#db = db;
    this.#id = id;
    this.#options = options;
    this.#events = events;
    this.#lastSeq = stored.lastSeq;
    this.#opsSinceSnapshot = stored.opsSinceSnapshot;
    this.live = stored.doc;
    this.saved = RgaDocument.loadFromSnapshot(stored.doc.encodeSnapshot(), 0);
  }

  static async load(
    db: Database,
    id: string,
    options: DocumentOptions,
    events: DocumentEvents,
  ): Promise<SharedDocument | null> {
    const stored = await loadDocument(db, id);
    return stored && new SharedDocument(db, id, stored, options, events);
  }

  get idle(): boolean {
    return this.#queue.length === 0 && this.#writing === null;
  }

  /** Edits accepted but not yet on disk. */
  get backlog(): number {
    return this.#queue.length;
  }

  /** Queue an edit that has already been applied to `live`. */
  submit(edit: Edit): void {
    this.#queue.push(edit);
    this.#schedule(FLUSH_MS);
  }

  /** Write one batch now. Resolves false if it failed and is still queued. */
  flush(): Promise<boolean> {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#writing ??= this.#write().then((ok) => {
      this.#writing = null;
      if (this.#queue.length > 0) this.#schedule(ok ? FLUSH_MS : RETRY_MS);
      else this.#events.idle();
      return ok;
    });
    return this.#writing;
  }

  /** For shutdown: write everything, giving up if the database keeps failing. */
  async drain(): Promise<void> {
    let failures = 0;
    while (!this.idle && failures < 3) {
      if (!(await this.flush())) failures++;
    }
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    if (this.#queue.length > 0) {
      this.#options.log(`lost ${this.#queue.length} unsaved updates of document ${this.#id}`);
    }
  }

  #schedule(delay: number): void {
    if (this.#timer === null && this.#writing === null) {
      this.#timer = setTimeout(() => void this.flush(), delay);
    }
  }

  /** Never rejects: failures are logged and reported as false. */
  async #write(): Promise<boolean> {
    const batch = this.#queue.slice(0, MAX_BATCH);
    if (batch.length === 0) return true;
    const ops = batch.reduce((sum, edit) => sum + edit.ops, this.#opsSinceSnapshot);
    try {
      this.#lastSeq = await appendUpdates(this.#db, this.#id, batch, ops);
      this.#queue.splice(0, batch.length);
      this.#opsSinceSnapshot = ops;
      for (const edit of batch) {
        this.saved.applyUpdate(edit.payload);
        this.#events.saved(edit);
      }
    } catch (error) {
      const code = (error as { cause?: { code?: string } }).cause?.code;
      if (code === FOREIGN_KEY_VIOLATION) {
        this.#queue.length = 0;
        this.#events.gone();
      } else {
        this.#options.log(`could not save document ${this.#id}: ${describeError(error)}`);
      }
      return false;
    }
    if (this.#opsSinceSnapshot >= this.#options.snapshotEvery) await this.#checkpoint();
    return true;
  }

  /** A failed snapshot loses nothing: the updates are saved, and the next batch tries again. */
  async #checkpoint(): Promise<void> {
    try {
      await saveSnapshot(this.#db, this.#id, this.saved.encodeSnapshot(), this.#lastSeq);
      this.#opsSinceSnapshot = 0;
    } catch (error) {
      this.#options.log(`could not snapshot document ${this.#id}: ${describeError(error)}`);
    }
  }
}
