/** Small WebAssembly modules for the tests of the scripts that rewrite them. */

import { encodeVarUint32, WASM_MAGIC } from "./wasmSectionReader";

export function text(value: string): number[] {
  const bytes = Array.from(new TextEncoder().encode(value));
  return [...encodeVarUint32(bytes.length), ...bytes];
}

export function section(id: number, payload: readonly number[]): number[] {
  return [id, ...encodeVarUint32(payload.length), ...payload];
}

export function nameSection(names: ReadonlyMap<number, string>): number[] {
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
export function buildWasm(
  bodies: readonly (readonly number[])[],
  lastSection: readonly number[],
): Uint8Array {
  return new Uint8Array([
    ...WASM_MAGIC,
    ...section(1, [2, 0x60, 0, 0, 0x60, 1, 0x7f, 0]),
    ...section(2, [1, ...text("env"), ...text("log"), 0x00, 0]),
    ...section(3, [
      ...encodeVarUint32(bodies.length),
      ...bodies.map((_, index) => index % 2),
    ]),
    ...section(10, [
      ...encodeVarUint32(bodies.length),
      ...bodies.flatMap((body) => [body.length, ...body]),
    ]),
    ...lastSection,
  ]);
}
