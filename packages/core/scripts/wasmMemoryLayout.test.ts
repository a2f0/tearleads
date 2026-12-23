import { describe, expect, it } from "bun:test";
import { assertStackBelowData } from "./wasmMemoryLayout";
import { encodeVarUint32, WASM_MAGIC } from "./wasmSectionReader";

const MIB = 1024 * 1024;
const I32 = 0x7f;
const MUTABLE = 1;

/** `i32.const <address>` as an initializer: a signed LEB128 number. */
function address(value: number): number[] {
  const bytes: number[] = [];
  let rest = value | 0;
  while (rest < -0x40 || rest > 0x3f) {
    bytes.push((rest & 0x7f) | 0x80);
    rest >>= 7;
  }
  return [0x41, ...bytes, rest & 0x7f, 0x0b];
}

function section(id: number, payload: readonly number[]): number[] {
  return [id, ...encodeVarUint32(payload.length), ...payload];
}

function globals(...entries: readonly (readonly number[])[]): number[] {
  return section(6, [entries.length, ...entries.flat()]);
}

function stackPointer(top: number): number[] {
  return [I32, MUTABLE, ...address(top)];
}

function data(...addresses: readonly number[]): number[] {
  return section(11, [
    addresses.length,
    ...addresses.flatMap((value) => [0, ...address(value), 3, 7, 8, 9]),
  ]);
}

function check(...sections: readonly (readonly number[])[]): () => void {
  const bytes = new Uint8Array([...WASM_MAGIC, ...sections.flat()]);
  return () => assertStackBelowData(bytes);
}

describe("assertStackBelowData", () => {
  it("accepts a stack that grows down from the start of the data", () => {
    check(globals(stackPointer(MIB)), data(MIB, MIB + 500))();
    check(globals(stackPointer(MIB)), data(MIB + 16))();
  });

  it("refuses data below the stack, whichever segment holds it", () => {
    const stack = globals(stackPointer(2 * MIB));
    expect(check(stack, data(1024))).toThrow(/must lie below the data/);
    expect(check(stack, data(3 * MIB, 1024))).toThrow(
      /down from 2097152\) must lie below the data \(from 1024\)/,
    );
  });

  it("reads addresses above 2 GiB, which are negative numbers in the file", () => {
    const top = 0xffffc000;
    expect(address(top)).toEqual([0x41, 0x80, 0x80, 0x7f, 0x0b]);
    expect(check(globals(stackPointer(top)), data(3 * MIB))).toThrow(
      /down from 4294950912\) must lie below the data \(from 3145728\)/,
    );
    expect(address(2 ** 31)).toEqual([
      0x41, 0x80, 0x80, 0x80, 0x80, 0x78, 0x0b,
    ]);
    expect(check(globals(stackPointer(2 ** 31)), data(3 * MIB))).toThrow(
      /down from 2147483648\)/,
    );
    check(globals(stackPointer(MIB)), data(MIB, 2 ** 31, top))();
  });

  it("refuses a stack that ends inside the low memory", () => {
    expect(check(globals(stackPointer(1024)), data(1024))).toThrow(
      /must lie below the data/,
    );
  });

  it("refuses a module whose stack pointer it cannot tell", () => {
    const constant = [I32, 0, ...address(MIB)];
    const imported = [I32, MUTABLE, 0x23, 0, 0x0b];
    for (const entries of [
      [],
      [constant],
      [stackPointer(MIB), stackPointer(MIB)],
    ]) {
      expect(check(globals(...entries), data(MIB))).toThrow(
        /not the only global/,
      );
    }
    expect(check(globals(imported), data(MIB))).toThrow(/not an i32 constant/);
    expect(check(data(MIB))).toThrow(/no global section/);
  });

  it("refuses a module that imports a global", () => {
    const memory = [0, 0, 2, 0, 1];
    const global = [0, 0, 3, I32, MUTABLE];
    const layout = [globals(stackPointer(MIB)), data(MIB)];
    check(section(2, [1, ...memory]), ...layout)();
    expect(check(section(2, [2, ...memory, ...global]), ...layout)).toThrow(
      /imports a global/,
    );
  });

  it("refuses data whose address it cannot tell", () => {
    const stack = globals(stackPointer(MIB));
    expect(check(stack)).toThrow(/no data section/);
    expect(check(stack, data())).toThrow(/no data segment/);
    const passive = section(11, [1, 1, 3, 7, 8, 9]);
    expect(check(stack, passive)).toThrow(/Unsupported WASM data segment/);
    const sum = [0x41, 8, 0x41, 8, 0x6a, 0x0b];
    expect(check(stack, section(11, [1, 0, ...sum, 1, 7]))).toThrow(
      /not a single constant/,
    );
  });
});
