import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  openUserDeviceDescriptor,
  sealUserDeviceDescriptor,
  type UserDeviceDescriptor,
} from "./userDeviceDescriptor";

/*
 * Device descriptors sealed by one implementation open in the other. The Rust
 * engine records what it seals in `descriptor_sealed_by_rust.jsonl`, which
 * this file opens; this file records what it seals in
 * `descriptor_sealed_by_typescript.jsonl`, which
 * `auth_device_descriptor_vectors_tests.rs` opens. Each side records its own
 * file with `DEVICE_DESCRIPTOR_VECTORS=record`.
 */

const VECTOR_DIR = resolve(
  import.meta.dir,
  "../../../../core/crates/tearleads-engine/src/auth/vectors",
);
const RUST_SEALED = resolve(VECTOR_DIR, "descriptor_sealed_by_rust.jsonl");
const TYPESCRIPT_SEALED = resolve(
  VECTOR_DIR,
  "descriptor_sealed_by_typescript.jsonl",
);
const USER_ID = "0b5ad0c4-1e7f-4a3b-9c2d-5e6f7a8b9c0d";
const DEVICE_ID = "7c3e9a1b-2d4f-4e6a-8b0c-1d2e3f4a5b6c";

/** The cases both implementations seal, as the Rust module lists them. */
const CASES: ReadonlyArray<{
  readonly name: string;
  readonly secretByte: number;
  readonly descriptor: UserDeviceDescriptor;
}> = [
  {
    name: "a platform and operating system",
    secretByte: 0x11,
    descriptor: { os: "iPadOS 19", platform: "ios" },
  },
  {
    name: "a platform alone",
    secretByte: 0x22,
    descriptor: { os: null, platform: "cli" },
  },
  {
    name: "an operating system outside ASCII",
    secretByte: 0x33,
    descriptor: { os: "漢字 OS", platform: "desktop" },
  },
  {
    name: "the longest operating system",
    secretByte: 0x44,
    descriptor: { os: "x".repeat(64), platform: "web" },
  },
];

interface DescriptorVector {
  readonly name: string;
  readonly secret: string;
  readonly userId: string;
  readonly deviceId: string;
  readonly descriptor: UserDeviceDescriptor;
  readonly encryptedDescriptor: string;
}

function readVectors(path: string): DescriptorVector[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line));
}

function open(vector: DescriptorVector, deviceId = vector.deviceId) {
  return openUserDeviceDescriptor({
    secret: base64ToBytes(vector.secret),
    userId: vector.userId,
    deviceId,
    encryptedDescriptor: vector.encryptedDescriptor,
  });
}

async function expectOpensEveryCase(path: string): Promise<void> {
  const vectors = readVectors(path);
  expect(vectors.map(({ name, descriptor }) => ({ name, descriptor }))).toEqual(
    CASES.map(({ name, descriptor }) => ({ name, descriptor })),
  );
  for (const vector of vectors) {
    expect(await open(vector)).toEqual(vector.descriptor);
    // The sealing binds the device: another's id does not open it.
    await expect(open(vector, USER_ID)).rejects.toThrow();
  }
}

test("a descriptor the Rust engine sealed opens here", async () => {
  await expectOpensEveryCase(RUST_SEALED);
});

test("a descriptor sealed here is recorded for the Rust engine to open", async () => {
  const { DEVICE_DESCRIPTOR_VECTORS } = process.env;
  if (DEVICE_DESCRIPTOR_VECTORS === "record") {
    const lines = [
      "# User device descriptors sealed by packages/crypto (sealUserDeviceDescriptor),",
      "# which the Rust engine opens in auth_device_descriptor_vectors_tests.rs.",
      "# Written by userDeviceDescriptorVectors.test.ts with",
      "# DEVICE_DESCRIPTOR_VECTORS=record; do not edit.",
    ];
    for (const { name, secretByte, descriptor } of CASES) {
      const secret = new Uint8Array(32).fill(secretByte);
      const vector: DescriptorVector = {
        name,
        secret: bytesToBase64(secret),
        userId: USER_ID,
        deviceId: DEVICE_ID,
        descriptor,
        encryptedDescriptor: await sealUserDeviceDescriptor({
          secret,
          userId: USER_ID,
          deviceId: DEVICE_ID,
          descriptor,
        }),
      };
      lines.push(JSON.stringify(vector));
    }
    writeFileSync(TYPESCRIPT_SEALED, `${lines.join("\n")}\n`);
  }
  await expectOpensEveryCase(TYPESCRIPT_SEALED);
});
