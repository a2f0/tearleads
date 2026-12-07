import { expect, test } from "bun:test";
import {
  formatContainerSystemSlot,
  isContainerSystemSlot,
  isNullableContainerSystemSlot,
} from "./containerSystemSlot";

test("a formatted 32-byte digest satisfies the wire schema", () => {
  const slot = formatContainerSystemSlot(
    new Uint8Array(32).map((_, index) => (index * 37 + 251) & 0xff),
  );
  expect(slot).toBe("sys_v1_-yBFao-02f4jSG2St9wBJktwlbrfBClOc5i94gcsUXY");
  expect(isContainerSystemSlot(slot)).toBe(true);
  expect(isNullableContainerSystemSlot(slot)).toBe(true);
  expect(isNullableContainerSystemSlot(null)).toBe(true);
  expect(isContainerSystemSlot(slot.slice(0, -1))).toBe(false);
  expect(isContainerSystemSlot(`${slot}=`)).toBe(false);
});

test("system slot formatting rejects non-SHA-256 digest lengths", () => {
  expect(() => formatContainerSystemSlot(new Uint8Array(31))).toThrow(
    "exactly 32 bytes",
  );
  expect(() => formatContainerSystemSlot(new Uint8Array(33))).toThrow(
    "exactly 32 bytes",
  );
});
