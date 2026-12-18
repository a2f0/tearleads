/**
 * Rewrites the function names of a WebAssembly binary into sort keys, so that
 * `wasm-opt --reorder-functions-by-name` lays out functions with similar
 * bodies next to each other.
 *
 * gzip only finds repeats inside a 32 KiB window, so the order of functions in
 * the code section decides how much of one monomorphization is paid for again
 * in the next. Sorting by mangled name already groups a crate's functions;
 * these keys go further: every implementation of one trait method
 * (`prost::Message::merge_field`, `Drop::drop`, `Iterator::fold`) is grouped
 * whatever type it is for, every instantiation of one generic function is
 * grouped whatever its type arguments are, and each group is laid out by
 * signature and then by size. Only the order changes: no function body does.
 *
 * Each rewritten name is `<key>\t<original name>`, so symbol reports recover
 * the original with {@link stripFunctionOrderKey}. The shipped module carries
 * no name section either way.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { demangleSymbolName } from "./rustSymbolDemangle";
import {
  BinaryReader,
  parseCodeBodySizes,
  parseImportFunctionCount,
  WASM_MAGIC,
} from "./wasmSectionReader";

/** Separates a sort key from the original name. No Rust symbol contains it. */
const ORDER_KEY_SEPARATOR = "\t";
const NAME_SUBSECTION_FUNCTIONS = 1;
const TRAIT_IMPL = /^<(.*) as ([^>]*)>::(.*)$/;

/** Returns the name a function had before its sort key was prepended. */
export function stripFunctionOrderKey(name: string): string {
  const separator = name.lastIndexOf(ORDER_KEY_SEPARATOR);
  return separator < 0 ? name : name.slice(separator + 1);
}

/**
 * Names the group a demangled symbol is laid out in: `Trait::method` for a
 * trait implementation, and otherwise its path with no leading `<` or `&`, so
 * that inherent methods sit beside their module's free functions.
 */
export function functionOrderGroup(demangled: string): string {
  const traitImpl = TRAIT_IMPL.exec(demangled);
  if (traitImpl) {
    return `${traitImpl[2]}::${traitImpl[3]}`;
  }
  return demangled.replace(/^[<&]+/, "");
}

function padded(value: number): string {
  return String(value).padStart(10, "0");
}

/** Builds the sort key for one defined function. */
export function functionOrderKey(
  rawName: string,
  typeIndex: number,
  bodyBytes: number,
): string {
  const group = functionOrderGroup(demangleSymbolName(rawName));
  return `${group}|${padded(typeIndex)}|${padded(bodyBytes)}`;
}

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

function withLength(payload: Uint8Array): Uint8Array[] {
  return [new Uint8Array(encodeVarUint32(payload.byteLength)), payload];
}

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

function readTypeIndices(
  bytes: Uint8Array,
  section: WasmSection | undefined,
): number[] {
  if (!section) return [];
  const reader = new BinaryReader(bytes, section.payloadStart, section.end);
  const count = reader.readVarUint32();
  const indices: number[] = [];
  for (let i = 0; i < count; i += 1) {
    indices.push(reader.readVarUint32());
  }
  return indices;
}

interface DefinedFunctions {
  readonly importedFunctions: number;
  readonly typeIndices: readonly number[];
  readonly bodySizes: readonly number[];
}

function rewriteFunctionNames(
  bytes: Uint8Array,
  start: number,
  end: number,
  functions: DefinedFunctions,
): Uint8Array {
  const reader = new BinaryReader(bytes, start, end);
  const encoder = new TextEncoder();
  const count = reader.readVarUint32();
  const parts: Uint8Array[] = [new Uint8Array(encodeVarUint32(count))];
  for (let i = 0; i < count; i += 1) {
    const index = reader.readVarUint32();
    const rawName = reader.readString();
    const local = index - functions.importedFunctions;
    const name =
      local < 0
        ? rawName
        : `${functionOrderKey(
            rawName,
            functions.typeIndices[local] ?? 0,
            functions.bodySizes[local] ?? 0,
          )}${ORDER_KEY_SEPARATOR}${rawName}`;
    parts.push(
      new Uint8Array(encodeVarUint32(index)),
      ...withLength(encoder.encode(name)),
    );
  }
  return concat(parts);
}

/**
 * Rewrites the payload of a `name` custom section, or returns `null` when the
 * custom section is not the name section or names no functions.
 */
function rewriteNameSection(
  bytes: Uint8Array,
  section: WasmSection,
  functions: DefinedFunctions,
): Uint8Array | null {
  const reader = new BinaryReader(bytes, section.payloadStart, section.end);
  const customNameStart = reader.position;
  if (reader.readString() !== "name") return null;
  const parts: Uint8Array[] = [
    bytes.subarray(customNameStart, reader.position),
  ];
  let rewritten = false;
  while (reader.remaining > 0) {
    const subsectionStart = reader.position;
    const id = reader.readByte();
    const size = reader.readVarUint32();
    const payloadStart = reader.position;
    reader.skip(size);
    if (id !== NAME_SUBSECTION_FUNCTIONS) {
      parts.push(bytes.subarray(subsectionStart, reader.position));
      continue;
    }
    rewritten = true;
    parts.push(
      new Uint8Array([id]),
      ...withLength(
        rewriteFunctionNames(bytes, payloadStart, reader.position, functions),
      ),
    );
  }
  return rewritten ? concat(parts) : null;
}

/**
 * Returns a copy of `bytes` whose defined functions are named by sort key.
 * Throws when the module names no functions, because the layout would then
 * silently fall back to an arbitrary order.
 */
export function rewriteFunctionNamesForOrdering(bytes: Uint8Array): Uint8Array {
  const sections = readSections(bytes);
  const find = (id: number) => sections.find((section) => section.id === id);
  const importSection = find(2);
  const codeSection = find(10);
  const functions: DefinedFunctions = {
    importedFunctions: importSection
      ? parseImportFunctionCount(
          bytes,
          importSection.payloadStart,
          importSection.end,
        )
      : 0,
    typeIndices: readTypeIndices(bytes, find(3)),
    bodySizes: codeSection
      ? parseCodeBodySizes(bytes, codeSection.payloadStart, codeSection.end)
      : [],
  };

  const parts: Uint8Array[] = [bytes.subarray(0, WASM_MAGIC.length)];
  let rewritten = false;
  for (const section of sections) {
    const payload =
      section.id === 0 ? rewriteNameSection(bytes, section, functions) : null;
    if (payload === null) {
      parts.push(bytes.subarray(section.start, section.end));
      continue;
    }
    rewritten = true;
    parts.push(new Uint8Array([0]), ...withLength(payload));
  }
  if (!rewritten) {
    throw new Error(
      "WASM module has no function names; build it with its name section to order its functions",
    );
  }
  return concat(parts);
}

function main(args: readonly string[]) {
  const [inputPath, outputPath] = args;
  if (!inputPath || args.length > 2) {
    throw new Error("usage: wasmFunctionOrder.ts <input.wasm> [output.wasm]");
  }
  const bytes = new Uint8Array(readFileSync(inputPath));
  writeFileSync(
    outputPath ?? inputPath,
    rewriteFunctionNamesForOrdering(bytes),
  );
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
