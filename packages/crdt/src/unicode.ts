export function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

export function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Throws if `text` contains an unpaired surrogate. The engine guarantees that no operation ever
 * splits a surrogate pair, so every block is well-formed UTF-16 and is always encodable as UTF-8.
 */
export function assertWellFormed(text: string): void {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (isHighSurrogate(code)) {
      if (!isLowSurrogate(text.charCodeAt(i + 1))) {
        throw new RangeError(`unpaired high surrogate at offset ${i}`);
      }
      i++;
    } else if (isLowSurrogate(code)) {
      throw new RangeError(`unpaired low surrogate at offset ${i}`);
    }
  }
}
