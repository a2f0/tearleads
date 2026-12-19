/**
 * Names the functions of a WebAssembly binary by the position each should have,
 * so that `wasm-opt --reorder-functions-by-name` lays similar functions out
 * next to each other, where gzip finds their shared bytes. See
 * {@link orderBySimilarity} for how the order is chosen. Only the order of
 * functions changes: no function body does.
 *
 * Run it on the optimized module, because the order depends on the final
 * bodies. `wasm-opt` can optimize without names and still sort by them here:
 * the module needs no name section, and gets one that names every function.
 *
 * Each new name is `<position>\t<original name>`, so a symbol report puts the
 * original names back with {@link restoreFunctionNames}.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { orderBySimilarity } from "./wasmFunctionSimilarity";
import {
  BinaryReader,
  encodeVarUint32,
  parseCodeBodies,
  parseFunctionNameSubsection,
  parseImportFunctionCount,
  WASM_MAGIC,
} from "./wasmSectionReader";

/** Separates a position from the original name. No Rust symbol contains it. */
const POSITION_SEPARATOR = "\t";
const NAME_SUBSECTION_FUNCTIONS = 1;
const SECTION_CUSTOM = 0;
const SECTION_IMPORT = 2;
const SECTION_CODE = 10;

interface WasmSection {
  readonly id: number;
  readonly start: number;
  readonly payloadStart: number;
  readonly end: number;
}

function readSections(bytes: Uint8Array): WasmSection[] {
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

/** Returns where the subsections of a `name` section start, or `null`. */
function nameSubsectionsStart(
  bytes: Uint8Array,
  section: WasmSection,
): number | null {
  if (section.id !== SECTION_CUSTOM) return null;
  const reader = new BinaryReader(bytes, section.payloadStart, section.end);
  return reader.readString() === "name" ? reader.position : null;
}

function readFunctionNames(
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

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function withLength(payload: Uint8Array): Uint8Array {
  return concat([new Uint8Array(encodeVarUint32(payload.byteLength)), payload]);
}

/** Encodes a name section that holds function names only. */
function encodeNameSection(names: ReadonlyMap<number, string>): Uint8Array {
  const encoder = new TextEncoder();
  const entries = [...names]
    .sort(([left], [right]) => left - right)
    .flatMap(([index, name]) => [
      new Uint8Array(encodeVarUint32(index)),
      withLength(encoder.encode(name)),
    ]);
  const count = new Uint8Array(encodeVarUint32(names.size));
  return concat([
    new Uint8Array([SECTION_CUSTOM]),
    withLength(
      concat([
        withLength(encoder.encode("name")),
        new Uint8Array([NAME_SUBSECTION_FUNCTIONS]),
        withLength(concat([count, ...entries])),
      ]),
    ),
  ]);
}

/** Returns a copy of `bytes` whose only names are the function names given. */
function replaceNames(
  bytes: Uint8Array,
  sections: readonly WasmSection[],
  names: ReadonlyMap<number, string>,
): Uint8Array {
  return concat([
    bytes.subarray(0, WASM_MAGIC.length),
    ...sections
      .filter((section) => nameSubsectionsStart(bytes, section) === null)
      .map((section) => bytes.subarray(section.start, section.end)),
    encodeNameSection(names),
  ]);
}

/**
 * Returns a copy of `bytes` whose defined functions are named by the position
 * each should have. Imported functions always come first and keep their names.
 */
export function nameFunctionsByPosition(bytes: Uint8Array): Uint8Array {
  const sections = readSections(bytes);
  const find = (id: number) => sections.find((section) => section.id === id);
  const code = find(SECTION_CODE);
  if (!code) throw new Error("WASM module defines no functions to order");
  const imports = find(SECTION_IMPORT);
  const importedFunctions = imports
    ? parseImportFunctionCount(bytes, imports.payloadStart, imports.end)
    : 0;
  const bodies = parseCodeBodies(bytes, code.payloadStart, code.end);
  const names = readFunctionNames(bytes, sections);
  orderBySimilarity(bodies).forEach((body, position) => {
    const index = importedFunctions + body;
    const key = String(position).padStart(10, "0");
    names.set(index, `${key}${POSITION_SEPARATOR}${names.get(index) ?? ""}`);
  });
  return replaceNames(bytes, sections, names);
}

/**
 * Returns a copy of `bytes` whose functions have the names they had before
 * {@link nameFunctionsByPosition}, for tools that read symbols.
 */
export function restoreFunctionNames(bytes: Uint8Array): Uint8Array {
  const sections = readSections(bytes);
  const names = new Map<number, string>();
  for (const [index, name] of readFunctionNames(bytes, sections)) {
    const original = name.slice(name.lastIndexOf(POSITION_SEPARATOR) + 1);
    if (original !== "") names.set(index, original);
  }
  return replaceNames(bytes, sections, names);
}

function main(args: readonly string[]) {
  const [inputPath, outputPath] = args;
  if (!inputPath || args.length > 2) {
    throw new Error("usage: wasmFunctionOrder.ts <input.wasm> [output.wasm]");
  }
  const bytes = new Uint8Array(readFileSync(inputPath));
  writeFileSync(outputPath ?? inputPath, nameFunctionsByPosition(bytes));
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
