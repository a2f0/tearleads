/**
 * Empties the functions of a WebAssembly module that print the frames of a
 * backtrace.
 *
 * Rust's standard library can end the message of a panic with a backtrace, so
 * it links the code for that into every module, with a whole demangler for the
 * names of functions. On WebAssembly the library cannot walk the stack: no
 * backtrace has a frame there, and this code never runs. `wasm-opt` keeps it
 * all the same, because the function table refers to it.
 *
 * An empty function traps. Run this on the module that cargo links, because it
 * finds the functions by their names, and let `wasm-opt` remove what nothing
 * calls any more.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { demangleSymbolName } from "./rustSymbolDemangle";
import {
  concatBytes,
  encodeVarUint32,
  parseCodeBodies,
  parseImportCounts,
  readFunctionNames,
  readSections,
  withLength,
} from "./wasmSectionReader";

const SECTION_IMPORT = 2;
const SECTION_CODE = 10;
/** A function without locals whose only instruction is `unreachable`. */
const EMPTY_BODY = withLength(new Uint8Array([0x00, 0x00, 0x0b]));

/**
 * What prints a frame. The names say where a function is defined. A symbol can
 * also name the demangler because its crate was the first to need a function of
 * `core`, which others then call as well.
 */
const PRINTS_FRAMES =
  /^<?&?(rustc_demangle::|std::backtrace_rs::print::BacktraceFrameFmt>::|std::backtrace_rs::symbolize::SymbolName as core::fmt::Display>::fmt$|std::sys::backtrace::output_filename$)/;
/** What would find the frames, were there an implementation for WebAssembly. */
const WALKS_THE_STACK = /^<?std::backtrace_rs::backtrace::(?!noop\b)/;

/** Returns a copy of `bytes` in which the code that prints frames is empty. */
export function emptyBacktracePrinter(bytes: Uint8Array): Uint8Array {
  const sections = readSections(bytes);
  const code = sections.find((section) => section.id === SECTION_CODE);
  if (!code) throw new Error("WASM module defines no functions");
  const imports = sections.find((section) => section.id === SECTION_IMPORT);
  const importedFunctions = imports
    ? parseImportCounts(bytes, imports.payloadStart, imports.end).functions
    : 0;
  const names = readFunctionNames(bytes, sections);
  const bodies = parseCodeBodies(bytes, code.payloadStart, code.end);
  let emptied = 0;
  const kept = bodies.map((body, position) => {
    const name = demangleSymbolName(
      names.get(importedFunctions + position) ?? "",
    );
    if (WALKS_THE_STACK.test(name)) {
      throw new Error(
        `Backtraces may have frames now: ${name} walks the stack`,
      );
    }
    if (!PRINTS_FRAMES.test(name)) return body;
    emptied += 1;
    return EMPTY_BODY;
  });
  if (emptied === 0) {
    throw new Error("Found no function that prints the frames of a backtrace");
  }
  return concatBytes([
    bytes.subarray(0, code.start),
    new Uint8Array([SECTION_CODE]),
    withLength(
      concatBytes([new Uint8Array(encodeVarUint32(kept.length)), ...kept]),
    ),
    bytes.subarray(code.end),
  ]);
}

function main(args: readonly string[]) {
  const [path] = args;
  if (!path || args.length > 1) {
    throw new Error("usage: wasmBacktracePrinter.ts <module.wasm>");
  }
  const bytes = new Uint8Array(readFileSync(path));
  writeFileSync(path, emptyBacktracePrinter(bytes));
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
