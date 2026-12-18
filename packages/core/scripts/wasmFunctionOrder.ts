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
 * Each rewritten name is `<key>\t<original name>`, so a symbol report puts the
 * original names back with {@link restoreFunctionNames}. The shipped module
 * carries no name section either way.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { demangleSymbolName } from "./rustSymbolDemangle";
import {
  BinaryReader,
  encodeVarUint32,
  parseCodeBodySizes,
  parseImportFunctionCount,
  WASM_MAGIC,
} from "./wasmSectionReader";

/** Separates a sort key from the original name. No Rust symbol contains it. */
const ORDER_KEY_SEPARATOR = "\t";
const NAME_SUBSECTION_FUNCTIONS = 1;
const AS = " as ";

/** Returns the name a function had before its sort key was prepended. */
function stripFunctionOrderKey(name: string): string {
  const separator = name.lastIndexOf(ORDER_KEY_SEPARATOR);
  return separator < 0 ? name : name.slice(separator + 1);
}

/**
 * Names the group a demangled symbol is laid out in: `Trait::method` for a
 * trait implementation, and otherwise its path with no leading `<` or `&`, so
 * that inherent methods sit beside their module's free functions.
 */
export function functionOrderGroup(demangled: string): string {
  return traitMethod(demangled) ?? demangled.replace(/^[<&]+/, "");
}

/**
 * Returns `Trait::method` for `<Type as Trait>::method`, or `null`. The
 * ` as ` and the `>` that closes the implementation are the ones directly
 * inside the leading `<`, so type arguments and nested projections such as
 * `<Box<<A as B>::C> as Trait<D>>::method` do not mislead it.
 */
function traitMethod(demangled: string): string | null {
  if (!demangled.startsWith("<")) return null;
  const { close, trait } = scanImplementation(demangled);
  if (trait < 0 || !demangled.startsWith("::", close + 1)) return null;
  return `${demangled.slice(trait, close)}${demangled.slice(close + 1)}`;
}

/**
 * Finds the `>` that closes the leading `<` and where the trait path starts,
 * each `-1` when absent. The `>` of a `->` closes nothing.
 */
function scanImplementation(demangled: string): {
  readonly close: number;
  readonly trait: number;
} {
  let depth = 0;
  let trait = -1;
  for (let i = 0; i < demangled.length; i += 1) {
    const char = demangled[i];
    if (char === "<") {
      depth += 1;
    } else if (char === ">" && demangled[i - 1] !== "-") {
      depth -= 1;
      if (depth === 0) return { close: i, trait };
    } else if (depth === 1 && demangled.startsWith(AS, i)) {
      trait = i + AS.length;
    }
  }
  return { close: -1, trait: -1 };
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

/** Maps a function's index and current name to its new name. */
type RenameFunction = (index: number, name: string) => string;

interface Renamed {
  readonly bytes: Uint8Array;
  /** How many function names changed. */
  readonly changed: number;
}

function renameFunctions(
  bytes: Uint8Array,
  start: number,
  end: number,
  rename: RenameFunction,
): Renamed {
  const reader = new BinaryReader(bytes, start, end);
  const encoder = new TextEncoder();
  const count = reader.readVarUint32();
  const parts: Uint8Array[] = [new Uint8Array(encodeVarUint32(count))];
  let changed = 0;
  for (let i = 0; i < count; i += 1) {
    const index = reader.readVarUint32();
    const name = reader.readString();
    const renamed = rename(index, name);
    if (renamed !== name) changed += 1;
    parts.push(
      new Uint8Array(encodeVarUint32(index)),
      ...withLength(encoder.encode(renamed)),
    );
  }
  return { bytes: concat(parts), changed };
}

/**
 * Rewrites the payload of a `name` custom section, or returns `null` when the
 * custom section is not the name section or has no function names.
 */
function renameInNameSection(
  bytes: Uint8Array,
  section: WasmSection,
  rename: RenameFunction,
): Renamed | null {
  const reader = new BinaryReader(bytes, section.payloadStart, section.end);
  const customNameStart = reader.position;
  if (reader.readString() !== "name") return null;
  const parts: Uint8Array[] = [
    bytes.subarray(customNameStart, reader.position),
  ];
  let changed: number | null = null;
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
    const renamed = renameFunctions(
      bytes,
      payloadStart,
      reader.position,
      rename,
    );
    changed = (changed ?? 0) + renamed.changed;
    parts.push(new Uint8Array([id]), ...withLength(renamed.bytes));
  }
  return changed === null ? null : { bytes: concat(parts), changed };
}

/** Returns a copy of `bytes` with every function name passed through `rename`. */
function renameAllFunctions(
  bytes: Uint8Array,
  sections: readonly WasmSection[],
  rename: RenameFunction,
): Renamed {
  const parts: Uint8Array[] = [bytes.subarray(0, WASM_MAGIC.length)];
  let changed = 0;
  for (const section of sections) {
    const renamed =
      section.id === 0 ? renameInNameSection(bytes, section, rename) : null;
    if (renamed === null) {
      parts.push(bytes.subarray(section.start, section.end));
      continue;
    }
    changed += renamed.changed;
    parts.push(new Uint8Array([0]), ...withLength(renamed.bytes));
  }
  return { bytes: concat(parts), changed };
}

/**
 * Returns a copy of `bytes` whose defined functions are named by sort key.
 * Throws when the module names none of them, because the layout would then
 * silently fall back to an arbitrary order.
 */
export function rewriteFunctionNamesForOrdering(bytes: Uint8Array): Uint8Array {
  const sections = readSections(bytes);
  const find = (id: number) => sections.find((section) => section.id === id);
  const importSection = find(2);
  const codeSection = find(10);
  const importedFunctions = importSection
    ? parseImportFunctionCount(
        bytes,
        importSection.payloadStart,
        importSection.end,
      )
    : 0;
  const typeIndices = readTypeIndices(bytes, find(3));
  const bodySizes = codeSection
    ? parseCodeBodySizes(bytes, codeSection.payloadStart, codeSection.end)
    : [];

  const renamed = renameAllFunctions(bytes, sections, (index, name) => {
    const local = index - importedFunctions;
    if (local < 0) return name;
    const key = functionOrderKey(
      name,
      typeIndices[local] ?? 0,
      bodySizes[local] ?? 0,
    );
    return `${key}${ORDER_KEY_SEPARATOR}${name}`;
  });
  if (renamed.changed === 0) {
    throw new Error(
      "WASM module names none of its functions; build it with its name section to order them",
    );
  }
  return renamed.bytes;
}

/**
 * Returns a copy of `bytes` whose functions have the names they had before
 * {@link rewriteFunctionNamesForOrdering}, for tools that read symbols.
 */
export function restoreFunctionNames(bytes: Uint8Array): Uint8Array {
  return renameAllFunctions(bytes, readSections(bytes), (_index, name) =>
    stripFunctionOrderKey(name),
  ).bytes;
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
