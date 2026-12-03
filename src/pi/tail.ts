// The end of a command's output, kept in bounded memory however much the command writes, so a
// tool result can't flood the model's context or trunkr's memory.

const newline = 10;

function countLines(bytes: Uint8Array): number {
  let count = 0;
  for (const byte of bytes) if (byte === newline) count += 1;
  return count;
}

function concat(chunks: Uint8Array[], length: number): Uint8Array {
  const joined = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }
  return joined;
}

/** The last `maxBytes` bytes and `maxLines` lines of a stream, with the totals it saw. */
export class OutputTail {
  #chunks: Uint8Array[] = [];
  #held = 0;
  #bytes = 0;
  #newlines = 0;

  constructor(
    readonly maxBytes: number,
    readonly maxLines: number,
  ) {}

  push(chunk: Uint8Array): void {
    this.#bytes += chunk.length;
    this.#newlines += countLines(chunk);
    this.#chunks.push(chunk);
    this.#held += chunk.length;
    // Hold at most twice the limit before dropping what can no longer be shown.
    if (this.#held > 2 * this.maxBytes) {
      const kept = this.#last(this.maxBytes);
      this.#chunks = [kept];
      this.#held = kept.length;
    }
  }

  #last(bytes: number): Uint8Array {
    const joined = concat(this.#chunks, this.#held);
    return joined.subarray(Math.max(0, joined.length - bytes));
  }

  /** The kept output as text, with a note of what was left out when anything was. */
  text(): string {
    let kept = this.#last(this.maxBytes);
    // The byte limit can fall inside a UTF-8 character; start at the next whole one.
    let start = 0;
    while (kept.length < this.#bytes && start < kept.length && ((kept[start] as number) & 0xc0) === 0x80) start += 1;
    kept = kept.subarray(start);
    let text = new TextDecoder().decode(kept);
    let shown = kept.length;
    const ends = text.endsWith("\n") ? 1 : 0;
    const lines = text.split("\n");
    if (lines.length - ends > this.maxLines) {
      text = lines.slice(-(this.maxLines + ends)).join("\n");
      shown = new TextEncoder().encode(text).length;
    } else if (shown === this.#bytes) {
      return text;
    }
    const total = this.#newlines + (text.endsWith("\n") ? 0 : 1);
    const shownLines = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
    return `${text}\n[output cut to its last ${shownLines} lines (${shown} bytes) of ${total} lines (${this.#bytes} bytes); narrow the command to see the rest]`;
  }
}
