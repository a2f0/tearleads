/**
 * Versioned little-endian binary frame primitives for the `host_sql_exec`
 * and `host_blob_op` imports, mirrored byte for byte by
 * `crates/tearleads-engine-wasm/src/host_frame.rs`.
 *
 * Every frame starts with {@link HOST_FRAME_VERSION}. Lengths and counts are
 * `u32`, integers `i64`, reals IEEE-754 `f64`, all little-endian. The reader
 * bounds-checks every read and requires a frame to be consumed exactly.
 */
export const HOST_FRAME_VERSION = 2;

export const SQL_TAG = {
  blob: 4,
  integer: 1,
  null: 0,
  real: 2,
  text: 3,
} as const;

export const SQL_STATUS = {
  busy: 1,
  cryptoFailed: 5,
  invalidInput: 4,
  io: 2,
  ok: 0,
  storageFull: 6,
  unavailable: 3,
} as const;

export const BLOB_OP = { delete: 2, read: 0, write: 1 } as const;

export const BLOB_STATUS = {
  data: 1,
  error: 3,
  notFound: 2,
  ok: 0,
  storageFull: 4,
} as const;

const UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});
const UTF8_ENCODER = new TextEncoder();
const MAX_U32 = 0xffff_ffff;
const MIN_I64 = -(2n ** 63n);
const MAX_I64 = 2n ** 63n - 1n;
const MAX_U64 = 2n ** 64n - 1n;
/** The longest text {@link FrameWriter.asciiText} copies byte by byte. */
const MAX_ASCII_COPY = 256;

/** A view of exactly `bytes`, never of the buffer around it. */
function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Bounds-checked cursor over one received frame. */
export class FrameReader {
  private readonly view: DataView;
  private offset = 0;

  /** Starts reading `bytes` after checking the leading version byte. */
  constructor(private readonly frame: Uint8Array) {
    this.view = viewOf(frame);
    if (this.u8() !== HOST_FRAME_VERSION) {
      throw new Error("unsupported frame version");
    }
  }

  get remaining(): number {
    return this.frame.byteLength - this.offset;
  }

  private advance(length: number): number {
    if (length > this.remaining) {
      throw new Error("frame is truncated");
    }
    const start = this.offset;
    this.offset += length;
    return start;
  }

  u8(): number {
    return this.view.getUint8(this.advance(1));
  }

  u32(): number {
    return this.view.getUint32(this.advance(4), true);
  }

  i64(): bigint {
    return this.view.getBigInt64(this.advance(8), true);
  }

  u64(): bigint {
    return this.view.getBigUint64(this.advance(8), true);
  }

  f64(): number {
    const real = this.view.getFloat64(this.advance(8), true);
    if (!Number.isFinite(real)) {
      throw new Error("frame real is not finite");
    }
    return real;
  }

  /**
   * Reads one `u32`-length-prefixed byte string as a view into the frame: it
   * is wiped with the frame, so a caller that keeps the bytes must copy them.
   */
  bytes(): Uint8Array {
    const length = this.u32();
    const start = this.advance(length);
    return this.frame.subarray(start, start + length);
  }

  /** Reads one `u32`-length-prefixed strict UTF-8 string. */
  text(): string {
    try {
      return UTF8_DECODER.decode(this.bytes());
    } catch (error: unknown) {
      if (error instanceof TypeError) {
        throw new Error("frame text is not UTF-8");
      }
      throw error;
    }
  }

  /** Requires the frame to have been consumed exactly. */
  finish(): void {
    if (this.remaining !== 0) {
      throw new Error("frame has trailing bytes");
    }
  }
}

/**
 * Growable frame builder. Every buffer it outgrows or abandons is zeroed, so
 * row data and blob plaintext never outlive the frame the host hands back.
 */
export class FrameWriter {
  private buffer: Uint8Array;
  private view: DataView;
  private length = 0;

  private constructor(
    capacity: number,
    private readonly allocate: (byteLength: number) => Uint8Array = (
      byteLength,
    ) => new Uint8Array(byteLength),
  ) {
    this.buffer = this.allocate(Math.max(capacity, 16));
    this.view = viewOf(this.buffer);
    this.u8(HOST_FRAME_VERSION);
  }

  /**
   * Makes room for `extra` bytes and returns where they start. It may replace
   * `buffer` and `view`, so callers read those only after it returns.
   */
  private reserve(extra: number): number {
    const needed = this.length + extra;
    if (needed > this.buffer.byteLength) {
      const grown = this.allocate(Math.max(needed, this.buffer.byteLength * 2));
      grown.set(this.buffer.subarray(0, this.length));
      this.buffer.fill(0);
      this.buffer = grown;
      this.view = viewOf(grown);
    }
    const start = this.length;
    this.length = needed;
    return start;
  }

  u8(value: number): void {
    const at = this.reserve(1);
    this.view.setUint8(at, value);
  }

  u32(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > MAX_U32) {
      throw new Error("frame field exceeds u32 length");
    }
    const at = this.reserve(4);
    this.view.setUint32(at, value, true);
  }

  u64(value: bigint): void {
    if (value < 0n || value > MAX_U64) {
      throw new Error(`count ${value} does not fit in 64 bits`);
    }
    const at = this.reserve(8);
    this.view.setBigUint64(at, value, true);
  }

  i64(value: bigint): void {
    if (value < MIN_I64 || value > MAX_I64) {
      throw new Error(`SQLite integer ${value} does not fit in 64 bits`);
    }
    const at = this.reserve(8);
    this.view.setBigInt64(at, value, true);
  }

  f64(value: number): void {
    const at = this.reserve(8);
    this.view.setFloat64(at, value, true);
  }

  /** Appends one `u32`-length-prefixed byte string. */
  bytes(value: Uint8Array): void {
    this.u32(value.byteLength);
    const at = this.reserve(value.byteLength);
    this.buffer.set(value, at);
  }

  /** Appends one `u32`-length-prefixed UTF-8 string. */
  text(value: string): void {
    // UTF-8 never needs more than three bytes per UTF-16 code unit.
    const worstCase = value.length * 3;
    const prefix = this.reserve(4 + worstCase);
    const { written } = UTF8_ENCODER.encodeInto(
      value,
      this.buffer.subarray(prefix + 4, prefix + 4 + worstCase),
    );
    this.view.setUint32(prefix, written, true);
    this.length = prefix + 4 + written;
  }

  /**
   * Appends `length` bytes of `memory` at `offset` as one `u32`-length-prefixed
   * string, after the text tag when it is a `cell`, if they are few and all
   * ASCII: then they are the UTF-8 of the string they decode to and need no
   * decoding. Otherwise it appends nothing and returns `false`.
   */
  asciiText(
    cell: boolean,
    memory: Uint8Array,
    offset: number,
    length: number,
  ): boolean {
    if (
      !Number.isInteger(offset) ||
      !Number.isInteger(length) ||
      offset < 0 ||
      length < 0 ||
      length > MAX_ASCII_COPY ||
      offset + length > memory.byteLength
    ) {
      return false;
    }
    const head = cell ? 5 : 4;
    const at = this.reserve(head + length);
    const buffer = this.buffer;
    const start = at + head;
    let seen = 0;
    for (let i = 0; i < length; i += 1) {
      const byte = memory[offset + i] ?? 0;
      seen |= byte;
      buffer[start + i] = byte;
    }
    if (seen > 0x7f) {
      buffer.fill(0, at, start + length);
      this.length = at;
      return false;
    }
    if (cell) {
      buffer[at] = SQL_TAG.text;
    }
    this.view.setUint32(start - 4, length, true);
    return true;
  }

  /** Appends a `u32` to fill in later with {@link setU32}; returns where. */
  reserveU32(): number {
    const at = this.reserve(4);
    this.view.setUint32(at, 0, true);
    return at;
  }

  /** Fills in a `u32` reserved by {@link reserveU32}. */
  setU32(at: number, value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > MAX_U32) {
      throw new Error("frame field exceeds u32 length");
    }
    this.view.setUint32(at, value, true);
  }

  /** Appends a `u64` to fill in later with {@link setU64}; returns where. */
  reserveU64(): number {
    const at = this.reserve(8);
    this.view.setBigUint64(at, 0n, true);
    return at;
  }

  /** Fills in a `u64` reserved by {@link reserveU64}. */
  setU64(at: number, value: bigint): void {
    if (value < 0n || value > MAX_U64) {
      throw new Error(`count ${value} does not fit in 64 bits`);
    }
    this.view.setBigUint64(at, value, true);
  }

  /**
   * Builds one frame with `fill` and returns it as a view the caller wipes
   * after delivering it. A frame abandoned because `fill` threw is zeroed.
   */
  static build(
    capacity: number,
    fill: (writer: FrameWriter) => void,
    allocate?: (byteLength: number) => Uint8Array,
  ): Uint8Array {
    const writer = new FrameWriter(capacity, allocate);
    try {
      fill(writer);
    } catch (error: unknown) {
      writer.buffer.fill(0);
      throw error;
    }
    return writer.buffer.subarray(0, writer.length);
  }
}
