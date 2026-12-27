import { describe, expect, it } from "bun:test";
import { emptyBacktracePrinter } from "./wasmBacktracePrinter";
import { buildWasm, nameSection, section, text } from "./wasmModuleFixture";

const DEMANGLER = "Cs5x4ni9L5Ght_14rustc_demangle";
const CORE = "CsjyCYk6C1TV_4core";
const DEMANGLE = `_RNv${DEMANGLER}8demangle`;
const DISPLAY = `_RNvXs1_${DEMANGLER}NtB5_8DemangleNtNt${CORE}3fmt7Display3fmt`;
const PRINT_FRAME =
  "_RNvMs_NtNtCs8S3hG3lcRCz_3std12backtrace_rs5printNtB4_17BacktraceFrameFmt21print_raw_with_column";
const OUTPUT_FILENAME =
  "_RNvNtNtCs8S3hG3lcRCz_3std3sys9backtrace15output_filename";
const SYMBOL_NAME_FMT = `_RNvXs0_NtNtCs8S3hG3lcRCz_3std12backtrace_rs9symbolizeNtB5_10SymbolNameNtNt${CORE}3fmt7Display3fmt`;
/** The demangler was the first crate to need this function of `core`. */
const SHARED = `_RNvMNt${CORE}5sliceSh11starts_with${DEMANGLER}`;
const TRACE = "_RNvNtNtCs8S3hG3lcRCz_3std12backtrace_rs9backtrace5trace";

const BODY = [0x00, 0x41, 1, 0x1a, 0x0b];
const EMPTY = [0x00, 0x00, 0x0b];

function named(...names: readonly string[]): number[] {
  return nameSection(
    new Map([
      [0, "log"],
      ...names.map((name, index): [number, string] => [index + 1, name]),
    ]),
  );
}

describe("emptyBacktracePrinter", () => {
  it("empties what prints a frame and changes nothing else", () => {
    const names = named(
      DEMANGLE,
      "main",
      DISPLAY,
      PRINT_FRAME,
      OUTPUT_FILENAME,
      SYMBOL_NAME_FMT,
    );
    const others = [...section(0, [...text("producers"), 0]), ...names];
    const bodies = [BODY, BODY, BODY, BODY, BODY, BODY];
    expect(emptyBacktracePrinter(buildWasm(bodies, others))).toEqual(
      buildWasm([EMPTY, BODY, EMPTY, EMPTY, EMPTY, EMPTY], others),
    );
  });

  it("keeps a function of another crate that the demangler shares", () => {
    const names = named(DEMANGLE, SHARED);
    expect(emptyBacktracePrinter(buildWasm([BODY, BODY], names))).toEqual(
      buildWasm([EMPTY, BODY], names),
    );
  });

  it("stops once the standard library can walk the stack", () => {
    const names = named(DEMANGLE, TRACE);
    expect(() => emptyBacktracePrinter(buildWasm([BODY, BODY], names))).toThrow(
      /backtrace::trace walks the stack/,
    );
  });

  it("stops if it finds nothing to empty", () => {
    expect(() => emptyBacktracePrinter(buildWasm([BODY], []))).toThrow(
      /Found no function/,
    );
  });
});
