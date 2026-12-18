import { describe, expect, it } from "bun:test";
import { inspectWasmBinary } from "./wasmBinaryInspect";
import {
  functionOrderGroup,
  functionOrderKey,
  restoreFunctionNames,
  rewriteFunctionNamesForOrdering,
} from "./wasmFunctionOrder";
import {
  BinaryReader,
  encodeVarUint32,
  parseFunctionNameSubsection,
  WASM_MAGIC,
} from "./wasmSectionReader";

/** Legacy-mangles `<tearleads_proto::v1::{type} as prost::message::Message>::{method}`. */
function mangledMessageMethod(type: string, method: string): string {
  const impl = `_$LT$tearleads_proto..v1..${type}$u20$as$u20$prost..message..Message$GT$`;
  return `_ZN${impl.length}${impl}${method.length}${method}17h0123456789abcdefE`;
}

const MERGE_FIELD_A = mangledMessageMethod("Alpha", "merge_field");
const MERGE_FIELD_B = mangledMessageMethod("Beta", "merge_field");
const ENCODE_RAW_A = mangledMessageMethod("Alpha", "encode_raw");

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

const SMALL_BODY = [0x00, 0x0b];
const LARGE_BODY = [0x00, 0x01, 0x01, 0x01, 0x0b];

describe("functionOrderGroup", () => {
  it("groups trait implementations by trait method, whatever the type", () => {
    expect(
      functionOrderGroup(
        "<tearleads_proto::v1::Alpha as prost::message::Message>::merge_field",
      ),
    ).toBe("prost::message::Message::merge_field");
    expect(
      functionOrderGroup(
        "<tearleads_proto::v1::Beta as prost::message::Message>::merge_field",
      ),
    ).toBe("prost::message::Message::merge_field");
  });

  it("groups implementations of a trait that has type arguments", () => {
    expect(functionOrderGroup("<Foo as core::convert::From<Bar>>::from")).toBe(
      "core::convert::From<Bar>::from",
    );
    expect(
      functionOrderGroup(
        "<<Foo as Trait>::run::{{closure#0}} as core::ops::function::FnOnce>::call_once",
      ),
    ).toBe("core::ops::function::FnOnce::call_once");
  });

  it("reads the implementation's own trait through nested projections", () => {
    expect(functionOrderGroup("<Foo as Trait<<A as B>::C>>::run")).toBe(
      "Trait<<A as B>::C>::run",
    );
    expect(functionOrderGroup("<Box<<A as B>::C>>::run")).toBe(
      "Box<<A as B>::C>>::run",
    );
    expect(functionOrderGroup("<fn() -> u8 as Trait>::run")).toBe("Trait::run");
  });

  it("keeps inherent methods and free functions beside their module", () => {
    expect(functionOrderGroup("<alloc::vec::Vec>::push")).toBe(
      "alloc::vec::Vec>::push",
    );
    expect(functionOrderGroup("<&str as core::cmp::Ord>::cmp")).toBe(
      "core::cmp::Ord::cmp",
    );
    expect(functionOrderGroup("tearleads_core::keying::base64::sextet")).toBe(
      "tearleads_core::keying::base64::sextet",
    );
  });
});

describe("functionOrderKey", () => {
  it("orders a group by signature, then by size as a number", () => {
    const keys = [
      functionOrderKey(MERGE_FIELD_A, 1, 20),
      functionOrderKey(MERGE_FIELD_B, 0, 1000),
      functionOrderKey(MERGE_FIELD_A, 0, 300),
      functionOrderKey(ENCODE_RAW_A, 3, 5),
    ].sort();
    expect(keys).toEqual([
      "prost::message::Message::encode_raw|0000000003|0000000005",
      "prost::message::Message::merge_field|0000000000|0000000300",
      "prost::message::Message::merge_field|0000000000|0000001000",
      "prost::message::Message::merge_field|0000000001|0000000020",
    ]);
  });

  it("falls back to the raw name for symbols it cannot demangle", () => {
    expect(functionOrderKey("tearleads_engine_alloc", 2, 7)).toBe(
      "tearleads_engine_alloc|0000000002|0000000007",
    );
  });
});

describe("rewriteFunctionNamesForOrdering", () => {
  const names = new Map([
    [0, "log"],
    [1, MERGE_FIELD_A],
    [2, ENCODE_RAW_A],
    [3, MERGE_FIELD_B],
  ]);
  const input = buildWasm(
    [SMALL_BODY, LARGE_BODY, LARGE_BODY],
    nameSection(names),
  );
  const output = rewriteFunctionNamesForOrdering(input);

  it("prepends a key built from each function's own signature and size", () => {
    // Body sizes include the one-byte length prefix.
    expect(readFunctionNames(output)).toEqual(
      new Map([
        [0, "log"],
        [
          1,
          `prost::message::Message::merge_field|0000000000|0000000003\t${MERGE_FIELD_A}`,
        ],
        [
          2,
          `prost::message::Message::encode_raw|0000000001|0000000006\t${ENCODE_RAW_A}`,
        ],
        [
          3,
          `prost::message::Message::merge_field|0000000000|0000000006\t${MERGE_FIELD_B}`,
        ],
      ]),
    );
  });

  it("sorts the two merge_field implementations next to each other", () => {
    const order = [...readFunctionNames(output)]
      .filter(([index]) => index > 0)
      .sort(([, left], [, right]) => (left < right ? -1 : 1))
      .map(([index]) => index);
    expect(order).toEqual([2, 1, 3]);
  });

  it("changes nothing outside the function names", () => {
    const nameSectionStart = input.byteLength - nameSection(names).length;
    expect(output.subarray(0, nameSectionStart)).toEqual(
      input.subarray(0, nameSectionStart),
    );
  });

  it("lets symbol reports read the original names", () => {
    const report = inspectWasmBinary(restoreFunctionNames(output), {
      topFunctions: 10,
    });
    expect(report.topFunctions.map((entry) => entry.name)).toContain(
      "<tearleads_proto::v1::Beta as prost::message::Message>::merge_field",
    );
  });

  it("keeps the other name subsections", () => {
    const moduleName = Uint8Array.from(section(0, text("module")));
    expect(Buffer.from(output).includes(Buffer.from(moduleName))).toBe(true);
  });

  it("is deterministic", () => {
    expect(rewriteFunctionNamesForOrdering(input)).toEqual(output);
  });

  it("refuses a module that names no functions", () => {
    expect(() =>
      rewriteFunctionNamesForOrdering(
        buildWasm([SMALL_BODY], section(0, [...text("producers"), 0])),
      ),
    ).toThrow(/names none of its functions/);
  });

  it("refuses a module that names only imported functions", () => {
    expect(() =>
      rewriteFunctionNamesForOrdering(
        buildWasm([SMALL_BODY], nameSection(new Map([[0, "log"]]))),
      ),
    ).toThrow(/names none of its functions/);
  });

  it("refuses input that is not a WebAssembly binary", () => {
    expect(() =>
      rewriteFunctionNamesForOrdering(new Uint8Array([1, 2, 3])),
    ).toThrow(/Invalid WebAssembly binary/);
  });
});

describe("restoreFunctionNames", () => {
  const names = new Map([
    [0, "log"],
    [1, MERGE_FIELD_A],
    [2, "tearleads_engine_alloc"],
  ]);
  const input = buildWasm([SMALL_BODY, LARGE_BODY], nameSection(names));

  it("undoes the rewrite byte for byte", () => {
    expect(
      restoreFunctionNames(rewriteFunctionNamesForOrdering(input)),
    ).toEqual(input);
  });

  it("leaves a module without keys unchanged", () => {
    expect(restoreFunctionNames(input)).toEqual(input);
  });
});
