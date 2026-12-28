/** Thrown for any malformed, truncated or inconsistent binary input. */
export class DecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DecodeError";
  }
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Number of bytes `text` occupies in UTF-8 (a lone surrogate counts as U+FFFD = 3 bytes). */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && isLowSurrogateAt(text, i + 1)) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

function isLowSurrogateAt(text: string, index: number): boolean {
  const code = text.charCodeAt(index); // NaN past the end, which fails both comparisons
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Growable byte sink: unsigned LEB128 varints and length-prefixed UTF-8 strings. */
export class Encoder {
  #buf = new Uint8Array(64);
  #pos = 0;

  get length(): number {
    return this.#pos;
  }

  /** Grow by doubling, so appends are amortized O(1). */
  #ensure(extra: number): void {
    const needed = this.#pos + extra;
    if (needed <= this.#buf.length) return;
    let capacity = this.#buf.length * 2;
    while (capacity < needed) capacity *= 2;
    const next = new Uint8Array(capacity);
    next.set(this.#buf.subarray(0, this.#pos));
    this.#buf = next;
  }

  writeUint8(value: number): void {
    this.#ensure(1);
    this.#buf[this.#pos++] = value;
  }

  /**
   * Unsigned LEB128: 7 bits per byte, high bit = "more follows". Uses arithmetic rather than bit
   * operators so it stays exact for every integer up to 2^53 - 1.
   */
  writeVarUint(value: number): void {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`varuint must be a non-negative safe integer, got ${value}`);
    }
    this.#ensure(8);
    let rest = value;
    while (rest >= 0x80) {
      this.#buf[this.#pos++] = (rest % 0x80) | 0x80;
      rest = Math.floor(rest / 0x80);
    }
    this.#buf[this.#pos++] = rest;
  }

  /** varuint byte length, then the UTF-8 bytes. */
  writeString(text: string): void {
    const byteLength = utf8Length(text);
    this.writeVarUint(byteLength);
    this.#ensure(byteLength);
    textEncoder.encodeInto(text, this.#buf.subarray(this.#pos, this.#pos + byteLength));
    this.#pos += byteLength;
  }

  /** Raw bytes, with no length prefix. */
  writeBytes(bytes: Uint8Array): void {
    this.#ensure(bytes.length);
    this.#buf.set(bytes, this.#pos);
    this.#pos += bytes.length;
  }

  /** A copy of everything written so far. */
  finish(): Uint8Array {
    return this.#buf.slice(0, this.#pos);
  }
}

/** Bounds-checked reader. Every failure is a DecodeError, never a silent out-of-range read. */
export class Decoder {
  readonly #bytes: Uint8Array;
  #pos = 0;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  get remaining(): number {
    return this.#bytes.length - this.#pos;
  }

  readUint8(): number {
    const byte = this.#bytes[this.#pos];
    if (byte === undefined) throw new DecodeError("unexpected end of input");
    this.#pos++;
    return byte;
  }

  readVarUint(): number {
    let result = 0;
    let scale = 1;
    for (let i = 0; i < 8; i++) {
      const byte = this.readUint8();
      result += (byte & 0x7f) * scale;
      if ((byte & 0x80) === 0) {
        if (result > Number.MAX_SAFE_INTEGER) throw new DecodeError("varuint exceeds 2^53 - 1");
        return result;
      }
      scale *= 0x80;
    }
    throw new DecodeError("varuint is too long");
  }

  /** Read an element count, rejecting counts that cannot possibly fit in what is left. */
  readCount(minBytesPerElement: number): number {
    const count = this.readVarUint();
    if (count * minBytesPerElement > this.remaining) {
      throw new DecodeError(`count ${count} exceeds the remaining input`);
    }
    return count;
  }

  /** The next `length` raw bytes, as a copy that does not alias the input. */
  readBytes(length: number): Uint8Array {
    if (length > this.remaining) throw new DecodeError("unexpected end of input");
    const bytes = this.#bytes.slice(this.#pos, this.#pos + length);
    this.#pos += length;
    return bytes;
  }

  readString(): string {
    const bytes = this.readBytes(this.readVarUint());
    try {
      return textDecoder.decode(bytes);
    } catch {
      throw new DecodeError("invalid UTF-8");
    }
  }

  /** Assert that the whole input has been consumed. */
  expectEnd(): void {
    if (this.remaining !== 0) throw new DecodeError(`${this.remaining} trailing bytes`);
  }
}
