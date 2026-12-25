/**
 * Names the functions of a WebAssembly binary by the position each should have,
 * so that `wasm-opt --reorder-functions-by-name` lays similar functions out
 * next to each other, where gzip finds their shared bytes. See
 * {@link orderBySimilarity} for how the order is chosen. Only the order of
 * functions changes: no function body does.
 *
 * The first functions stay in front, up to index 127, because a call names them
 * in one byte. `wasm-opt --reorder-functions` puts the most called ones there.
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
  concatBytes,
  encodeVarUint32,
  nameSubsectionsStart,
  parseCodeBodies,
  parseImportCounts,
  readFunctionNames,
  readSections,
  WASM_MAGIC,
  type WasmSection,
  withLength,
} from "./wasmSectionReader";

/** Separates a position from the original name. No Rust symbol contains it. */
const POSITION_SEPARATOR = "\t";
/** How many function indices a call can encode in one byte. */
const ONE_BYTE_INDICES = 128;
const NAME_SUBSECTION_FUNCTIONS = 1;
const SECTION_CUSTOM = 0;
const SECTION_IMPORT = 2;
const SECTION_CODE = 10;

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
  return concatBytes([
    new Uint8Array([SECTION_CUSTOM]),
    withLength(
      concatBytes([
        withLength(encoder.encode("name")),
        new Uint8Array([NAME_SUBSECTION_FUNCTIONS]),
        withLength(concatBytes([count, ...entries])),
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
  return concatBytes([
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
 * Functions whose index is below `keptIndices` keep it.
 */
export function nameFunctionsByPosition(
  bytes: Uint8Array,
  keptIndices = ONE_BYTE_INDICES,
): Uint8Array {
  const sections = readSections(bytes);
  const find = (id: number) => sections.find((section) => section.id === id);
  const code = find(SECTION_CODE);
  if (!code) throw new Error("WASM module defines no functions to order");
  const imports = find(SECTION_IMPORT);
  const importedFunctions = imports
    ? parseImportCounts(bytes, imports.payloadStart, imports.end).functions
    : 0;
  const bodies = parseCodeBodies(bytes, code.payloadStart, code.end);
  const names = readFunctionNames(bytes, sections);
  const keptInPlace = Math.max(0, keptIndices - importedFunctions);
  orderBySimilarity(bodies, keptInPlace).forEach((body, position) => {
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
