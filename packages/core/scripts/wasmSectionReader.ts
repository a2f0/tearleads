/** Low-level WebAssembly binary section & LEB128 readers, and what writes them. */

export const WASM_MAGIC = [
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
] as const;

export const SECTION_NAMES = [
  "custom",
  "type",
  "import",
  "function",
  "table",
  "memory",
  "global",
  "export",
  "start",
  "element",
  "code",
  "data",
  "data-count",
] as const;

/** Encodes an unsigned 32-bit integer as LEB128. */
export function encodeVarUint32(value: number): number[] {
  const out: number[] = [];
  let remaining = value >>> 0;
  do {
    let byte = remaining & 0x7f;
    remaining >>>= 7;
    if (remaining !== 0) byte |= 0x80;
    out.push(byte);
  } while (remaining !== 0);
  return out;
}

export class BinaryReader {
  private offset: number;
  private readonly end: number;

  constructor(
    private readonly bytes: Uint8Array,
    start = 0,
    end = bytes.byteLength,
  ) {
    this.offset = start;
    this.end = end;
  }

  get position(): number {
    return this.offset;
  }

  get remaining(): number {
    return this.end - this.offset;
  }

  readByte(): number {
    if (this.offset >= this.end) {
      throw new Error("Unexpected end of WASM binary");
    }
    const byte = this.bytes[this.offset];
    if (byte === undefined) {
      throw new Error("Unexpected out-of-bounds WASM read");
    }
    this.offset += 1;
    return byte;
  }

  skip(count: number): void {
    if (count < 0 || this.offset + count > this.end) {
      throw new Error("Unexpected end of WASM binary while skipping");
    }
    this.offset += count;
  }

  readVarUint32(): number {
    let result = 0;
    let shift = 0;
    while (shift < 35) {
      const byte = this.readByte();
      result |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        return result >>> 0;
      }
      shift += 7;
    }
    throw new Error("Malformed LEB128 varuint32 in WASM binary");
  }

  /** Reads a signed number, such as the operand of `i32.const`. */
  readVarInt32(): number {
    let result = 0;
    let shift = 0;
    while (shift < 35) {
      const byte = this.readByte();
      result |= (byte & 0x7f) << shift;
      shift += 7;
      if ((byte & 0x80) === 0) {
        const negative = shift < 32 && (byte & 0x40) !== 0;
        return negative ? result | (-1 << shift) : result;
      }
    }
    throw new Error("Malformed LEB128 varint32 in WASM binary");
  }

  readString(): string {
    const length = this.readVarUint32();
    if (this.offset + length > this.end) {
      throw new Error("Malformed UTF-8 string length in WASM binary");
    }
    const slice = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return new TextDecoder("utf-8", { fatal: false }).decode(slice);
  }
}

export interface WasmSection {
  readonly id: number;
  readonly start: number;
  readonly payloadStart: number;
  readonly end: number;
}

export function readSections(bytes: Uint8Array): WasmSection[] {
  if (
    bytes.byteLength < WASM_MAGIC.length ||
    WASM_MAGIC.some((byte, index) => bytes[index] !== byte)
  ) {
    throw new Error("Invalid WebAssembly binary header or version");
  }
  const reader = new BinaryReader(bytes, WASM_MAGIC.length);
  const sections: WasmSection[] = [];
  while (reader.remaining > 0) {
    const start = reader.position;
    const id = reader.readByte();
    const size = reader.readVarUint32();
    const payloadStart = reader.position;
    reader.skip(size);
    sections.push({ id, start, payloadStart, end: reader.position });
  }
  return sections;
}

function skipLimits(reader: BinaryReader): void {
  const flags = reader.readByte();
  reader.readVarUint32();
  if ((flags & 0x01) !== 0) {
    reader.readVarUint32();
  }
}

/** What a module imports: the number of functions and of globals. */
export function parseImportCounts(
  bytes: Uint8Array,
  start: number,
  end: number,
): { readonly functions: number; readonly globals: number } {
  const reader = new BinaryReader(bytes, start, end);
  const count = reader.readVarUint32();
  let functions = 0;
  let globals = 0;
  for (let i = 0; i < count; i += 1) {
    reader.readString();
    reader.readString();
    const kind = reader.readByte();
    if (kind === 0x00) {
      functions += 1;
      reader.readVarUint32();
    } else if (kind === 0x01) {
      reader.readByte();
      skipLimits(reader);
    } else if (kind === 0x02) {
      skipLimits(reader);
    } else if (kind === 0x03) {
      globals += 1;
      reader.readByte();
      reader.readByte();
    } else {
      throw new Error(`Unsupported WASM import kind 0x${kind.toString(16)}`);
    }
  }
  return { functions, globals };
}

export function parseExportFunctionNames(
  bytes: Uint8Array,
  start: number,
  end: number,
): Map<number, string> {
  const reader = new BinaryReader(bytes, start, end);
  const count = reader.readVarUint32();
  const names = new Map<number, string>();
  for (let i = 0; i < count; i += 1) {
    const name = reader.readString();
    const kind = reader.readByte();
    const index = reader.readVarUint32();
    if (kind === 0x00 && !names.has(index)) {
      names.set(index, name);
    }
  }
  return names;
}

/** Returns the bytes of each function body, its length prefix included. */
export function parseCodeBodies(
  bytes: Uint8Array,
  start: number,
  end: number,
): Uint8Array[] {
  const reader = new BinaryReader(bytes, start, end);
  const count = reader.readVarUint32();
  const bodies: Uint8Array[] = [];
  for (let i = 0; i < count; i += 1) {
    const bodyStart = reader.position;
    const bodySize = reader.readVarUint32();
    reader.skip(bodySize);
    bodies.push(bytes.subarray(bodyStart, reader.position));
  }
  return bodies;
}

export function parseFunctionNameSubsection(
  bytes: Uint8Array,
  start: number,
  end: number,
): Map<number, string> {
  const reader = new BinaryReader(bytes, start, end);
  const names = new Map<number, string>();
  while (reader.remaining > 0) {
    const subId = reader.readByte();
    const subSize = reader.readVarUint32();
    const subStart = reader.position;
    const subEnd = subStart + subSize;
    if (subEnd > end) {
      throw new Error("Malformed WASM name subsection length");
    }
    if (subId === 1) {
      const subReader = new BinaryReader(bytes, subStart, subEnd);
      const count = subReader.readVarUint32();
      for (let i = 0; i < count; i += 1) {
        const index = subReader.readVarUint32();
        const name = subReader.readString();
        names.set(index, name);
      }
      return names;
    }
    reader.skip(subSize);
  }
  return names;
}

/** Returns where the subsections of a `name` section start, or `null`. */
export function nameSubsectionsStart(
  bytes: Uint8Array,
  section: WasmSection,
): number | null {
  if (section.id !== 0) return null;
  const reader = new BinaryReader(bytes, section.payloadStart, section.end);
  return reader.readString() === "name" ? reader.position : null;
}

/** The names of the functions by index, imported ones included. */
export function readFunctionNames(
  bytes: Uint8Array,
  sections: readonly WasmSection[],
): Map<number, string> {
  for (const section of sections) {
    const start = nameSubsectionsStart(bytes, section);
    if (start !== null) {
      return parseFunctionNameSubsection(bytes, start, section.end);
    }
  }
  return new Map();
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/** Puts the length of `payload` in front of it. */
export function withLength(payload: Uint8Array): Uint8Array {
  return concatBytes([
    new Uint8Array(encodeVarUint32(payload.byteLength)),
    payload,
  ]);
}
