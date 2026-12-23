/**
 * Checks that the linker put the stack of a WebAssembly module below its data.
 *
 * Both WASM builds pass `--low-memory-unused` to `wasm-opt`, which folds
 * `x + 8` into the offset of a load or store. The two differ only if `x + 8`
 * wraps around to an address below 1024: the sum reads that address, the offset
 * traps. With the stack at the bottom of memory, growing down to address 0,
 * only a stack that is about to overflow has anything there. With the data at
 * the bottom, a table or a string could lie there, so the builds must stop.
 *
 * Run it on the module that cargo links, before `wasm-opt`.
 */

import { readFileSync } from "node:fs";
import {
  BinaryReader,
  parseImportCounts,
  readSections,
} from "./wasmSectionReader";

/** The addresses that `wasm-opt --low-memory-unused` takes for unused. */
const LOW_MEMORY_BYTES = 1024;
const SECTION_IMPORT = 2;
const SECTION_GLOBAL = 6;
const SECTION_DATA = 11;
const TYPE_I32 = 0x7f;
const OPCODE_END = 0x0b;
const OPCODE_I32_CONST = 0x41;
const SEGMENT_ACTIVE = 0;

/** Reads the constant expression `i32.const <address>`. */
function readAddress(reader: BinaryReader, owner: string): number {
  if (reader.readByte() !== OPCODE_I32_CONST) {
    throw new Error(`The address of the ${owner} is not an i32 constant`);
  }
  // The operand is signed, so an address from 2 GiB on is a negative number.
  const address = reader.readVarInt32() >>> 0;
  if (reader.readByte() !== OPCODE_END) {
    throw new Error(`The address of the ${owner} is not a single constant`);
  }
  return address;
}

/** Where the stack starts, growing down: the module's only global. */
function readStackTop(reader: BinaryReader): number {
  const isStackPointer =
    reader.readVarUint32() === 1 &&
    reader.readByte() === TYPE_I32 &&
    reader.readByte() === 1;
  if (!isStackPointer) {
    throw new Error("The stack pointer is not the only global of the module");
  }
  return readAddress(reader, "stack");
}

/** The lowest address that the module's data segments fill. */
function readDataStart(reader: BinaryReader): number {
  const count = reader.readVarUint32();
  if (count === 0) throw new Error("WASM module has no data segment");
  let lowest = Number.POSITIVE_INFINITY;
  for (let i = 0; i < count; i += 1) {
    const kind = reader.readVarUint32();
    if (kind !== SEGMENT_ACTIVE) {
      throw new Error(`Unsupported WASM data segment kind ${kind}`);
    }
    lowest = Math.min(lowest, readAddress(reader, "data"));
    reader.skip(reader.readVarUint32());
  }
  return lowest;
}

/** Throws unless the low addresses of the module belong to its stack. */
export function assertStackBelowData(bytes: Uint8Array): void {
  const sections = readSections(bytes);
  const imports = sections.find(({ id }) => id === SECTION_IMPORT);
  if (
    imports &&
    parseImportCounts(bytes, imports.payloadStart, imports.end).globals > 0
  ) {
    throw new Error("WASM module imports a global, which may hold an address");
  }
  const read = (id: number, name: string): BinaryReader => {
    const section = sections.find((candidate) => candidate.id === id);
    if (!section) throw new Error(`WASM module has no ${name} section`);
    return new BinaryReader(bytes, section.payloadStart, section.end);
  };
  const stackTop = readStackTop(read(SECTION_GLOBAL, "global"));
  const dataStart = readDataStart(read(SECTION_DATA, "data"));
  if (stackTop <= LOW_MEMORY_BYTES || dataStart < stackTop) {
    throw new Error(
      `The stack (down from ${stackTop}) must lie below the data (from ${dataStart}) for wasm-opt --low-memory-unused`,
    );
  }
}

function main(args: readonly string[]) {
  const [path] = args;
  if (!path || args.length > 1) {
    throw new Error("usage: wasmMemoryLayout.ts <input.wasm>");
  }
  assertStackBelowData(new Uint8Array(readFileSync(path)));
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
