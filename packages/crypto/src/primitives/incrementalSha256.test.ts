import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { bytesToHex } from "./hex";
import { createIncrementalSha256 } from "./incrementalSha256";
import { sha256Hex } from "./seedDerivation";

function patternBytes(length: number): Uint8Array {
  return new Uint8Array(length).map((_, index) => (index * 31 + 7) & 0xff);
}

function nodeSha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function incrementalHex(data: Uint8Array, chunkBytes: number): string {
  const hash = createIncrementalSha256();
  for (let offset = 0; offset < data.byteLength; offset += chunkBytes) {
    hash.update(data.subarray(offset, offset + chunkBytes));
  }
  return bytesToHex(hash.digest());
}

test("an empty stream is the SHA-256 of no input", () => {
  expect(bytesToHex(createIncrementalSha256().digest())).toBe(
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  );
  const hash = createIncrementalSha256();
  hash.update(new Uint8Array());
  expect(bytesToHex(hash.digest())).toBe(
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  );
});

test("any chunking gives the one-shot digest", () => {
  // Sizes on each side of a SHA-256 block, of the small-update buffer, and
  // of one RPC slice.
  const data = patternBytes(600_000);
  const expected = nodeSha256Hex(data);
  for (const chunkBytes of [
    63,
    64,
    65,
    4096,
    16 * 1024 - 1,
    16 * 1024,
    16 * 1024 + 1,
    256 * 1024 - 1,
    256 * 1024,
    256 * 1024 + 1,
    600_000,
  ]) {
    expect(incrementalHex(data, chunkBytes)).toBe(expected);
  }
  expect(sha256Hex(data)).toBe(expected);
});

test("mixed small and large updates keep their order", () => {
  const parts = [1, 200, 16 * 1024, 3, 300_000, 0, 5, 20_000, 64, 1].map(
    (length, index) => patternBytes(length).map((byte) => byte ^ index),
  );
  const hash = createIncrementalSha256();
  const node = createHash("sha256");
  for (const part of parts) {
    hash.update(part);
    node.update(part);
  }
  expect(bytesToHex(hash.digest())).toBe(node.digest("hex"));
});

test("an update is hashed as it was when it was given", () => {
  const small = patternBytes(100);
  const large = patternBytes(100_000);
  const expected = nodeSha256Hex(new Uint8Array([...small, ...large]));

  const hash = createIncrementalSha256();
  hash.update(small);
  small.fill(0);
  hash.update(large);
  large.fill(0);
  expect(bytesToHex(hash.digest())).toBe(expected);
});

test("two streams do not share state", () => {
  const left = createIncrementalSha256();
  const right = createIncrementalSha256();
  left.update(patternBytes(70_000));
  right.update(patternBytes(10));
  left.update(patternBytes(5));
  right.update(patternBytes(90_000));
  expect(bytesToHex(left.digest())).toBe(
    nodeSha256Hex(
      new Uint8Array([...patternBytes(70_000), ...patternBytes(5)]),
    ),
  );
  expect(bytesToHex(right.digest())).toBe(
    nodeSha256Hex(
      new Uint8Array([...patternBytes(10), ...patternBytes(90_000)]),
    ),
  );
});

test("a finalized stream refuses further use", () => {
  const hash = createIncrementalSha256();
  hash.update(patternBytes(10));
  hash.digest();
  expect(() => hash.digest()).toThrow("already been finalized");
  expect(() => hash.update(patternBytes(1))).toThrow("already been finalized");
});
