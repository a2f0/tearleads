import { describe, expect, it } from "bun:test";
import { inspectWasmBinary } from "./wasmBinaryInspect";
import {
  nameFunctionsByPosition,
  restoreFunctionNames,
} from "./wasmFunctionOrder";
import {
  BinaryReader,
  encodeVarUint32,
  parseFunctionNameSubsection,
  WASM_MAGIC,
} from "./wasmSectionReader";

function text(value: string): number[] {
  const bytes = Array.from(new TextEncoder().encode(value));
  return [...encodeVarUint32(bytes.length), ...bytes];
}

function section(id: number, payload: readonly number[]): number[] {
  return [id, ...encodeVarUint32(payload.length), ...payload];
}

function nameSection(names: ReadonlyMap<number, string>): number[] {
  return section(0, [
    ...text("name"),
    ...section(0, text("module")),
    ...section(1, [
      names.size,
      ...[...names].flatMap(([index, name]) => [index, ...text(name)]),
    ]),
  ]);
}

/** One imported function (index 0) and one defined function per body. */
function buildWasm(
  bodies: readonly (readonly number[])[],
  lastSection: readonly number[],
): Uint8Array {
  return new Uint8Array([
    ...WASM_MAGIC,
    ...section(1, [2, 0x60, 0, 0, 0x60, 1, 0x7f, 0]),
    ...section(2, [1, ...text("env"), ...text("log"), 0x00, 0]),
    ...section(3, [bodies.length, ...bodies.map((_, index) => index % 2)]),
    ...section(10, [
      bodies.length,
      ...bodies.flatMap((body) => [body.length, ...body]),
    ]),
    ...lastSection,
  ]);
}

function readFunctionNames(bytes: Uint8Array): Map<number, string> {
  const reader = new BinaryReader(bytes, WASM_MAGIC.length);
  while (reader.remaining > 0) {
    const id = reader.readByte();
    const size = reader.readVarUint32();
    const end = reader.position + size;
    if (id === 0) {
      const custom = new BinaryReader(bytes, reader.position, end);
      if (custom.readString() === "name") {
        return parseFunctionNameSubsection(bytes, custom.position, end);
      }
    }
    reader.skip(size);
  }
  return new Map();
}

const FIRST_BODY = [0x00, 0x41, 1, 0x41, 2, 0x6a, 0x41, 3, 0x6a, 0x1a, 0x0b];
const OTHER_BODY = [0x00, 0x20, 0, 0x20, 1, 0x7e, 0x20, 2, 0x7e, 0x1a, 0x0b];
const LIKE_FIRST_BODY = [0x00, 0x41, 9, ...FIRST_BODY.slice(3)];
const BODIES = [FIRST_BODY, OTHER_BODY, LIKE_FIRST_BODY];

describe("nameFunctionsByPosition", () => {
  const unnamed = buildWasm(BODIES, []);
  const names = new Map([
    [0, "log"],
    [1, "first"],
    [2, "other"],
    [3, "like_first"],
  ]);
  const named = buildWasm(BODIES, nameSection(names));

  it("names the functions of a module without names by their position", () => {
    expect(readFunctionNames(nameFunctionsByPosition(unnamed))).toEqual(
      new Map([
        [1, "0000000000\t"],
        [2, "0000000002\t"],
        [3, "0000000001\t"],
      ]),
    );
  });

  it("prepends the position to the names a module has", () => {
    expect(readFunctionNames(nameFunctionsByPosition(named))).toEqual(
      new Map([
        [0, "log"],
        [1, "0000000000\tfirst"],
        [2, "0000000002\tother"],
        [3, "0000000001\tlike_first"],
      ]),
    );
  });

  it("changes nothing but the names", () => {
    const start = unnamed.byteLength;
    expect(nameFunctionsByPosition(unnamed).subarray(0, start)).toEqual(
      unnamed,
    );
    expect(nameFunctionsByPosition(named).subarray(0, start)).toEqual(unnamed);
  });

  it("keeps other custom sections", () => {
    const producers = section(0, [...text("producers"), 0]);
    const output = nameFunctionsByPosition(buildWasm(BODIES, producers));
    expect(Buffer.from(output).includes(Buffer.from(producers))).toBe(true);
  });

  it("is deterministic", () => {
    expect(nameFunctionsByPosition(named)).toEqual(
      nameFunctionsByPosition(named),
    );
  });

  it("refuses a module that defines no functions", () => {
    expect(() => nameFunctionsByPosition(new Uint8Array(WASM_MAGIC))).toThrow(
      /defines no functions/,
    );
  });

  it("refuses input that is not a WebAssembly binary", () => {
    expect(() => nameFunctionsByPosition(new Uint8Array([1, 2, 3]))).toThrow(
      /Invalid WebAssembly binary/,
    );
  });

  it("lets symbol reports read the original names", () => {
    const report = inspectWasmBinary(
      restoreFunctionNames(nameFunctionsByPosition(named)),
      { topFunctions: 10 },
    );
    expect(report.topFunctions.map((entry) => entry.name)).toContain(
      "like_first",
    );
  });
});

describe("restoreFunctionNames", () => {
  it("drops the positions and leaves unnamed functions unnamed", () => {
    const partlyNamed = buildWasm(
      BODIES,
      nameSection(
        new Map([
          [0, "log"],
          [2, "other"],
        ]),
      ),
    );
    const output = nameFunctionsByPosition(partlyNamed);
    expect(readFunctionNames(output).size).toBe(4);
    expect(readFunctionNames(restoreFunctionNames(output))).toEqual(
      new Map([
        [0, "log"],
        [2, "other"],
      ]),
    );
  });
});
