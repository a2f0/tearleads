import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { defaultCoreTransport } from "@tearleads/core/wasm";
import { MAX_SEALED_CONTAINER_KEK_KEYRING_BASE64_LENGTH } from "@tearleads/validators/util";
import { computeKeyingDomainHash } from "../core/canonical";
import { KeyingVerificationError } from "../core/verificationError";
import { MAX_INLINE_SEALED_LENGTH } from "../documentContentKey/documentContentKeyWire";
import {
  assertSealedContainerKekKeyringLength,
  computeContainerKekKeyringHash,
  normalizeContainerKekKeyring,
  openContainerKekKeyring,
  sealContainerKekKeyring,
} from "./containerKekKeyring";
import { normalizeContainerKekPredecessorBridge } from "./containerKekPredecessor";
import { measureSealedText } from "./containerKekSealedWire";
import {
  CONTAINER_KEK_MATERIAL_ID_PREFIX,
  type ContainerKekKeyring,
  type ContainerKekKeyringEntry,
} from "./containerKekTypes";

/*
 * What the vectors cannot hold of the sealed container KEK artifacts: a
 * keyring whose sealed text is too long to cross whole, and what of a
 * keyring and a bridge the adapters return.
 */

afterEach(() => {
  mock.restore();
});

/** The methods a run called, in order. */
async function methodsOf(run: () => Promise<unknown>): Promise<string[]> {
  const methods: string[] = [];
  const { dispatch } = defaultCoreTransport;
  // The transport reuses its request buffer, so a request is read as it is
  // sent and not afterwards.
  spyOn(defaultCoreTransport, "dispatch").mockImplementation((request) => {
    const text = Buffer.from(request.subarray(0, 160)).toString("latin1");
    methods.push(/ContainerKeyingService\/(\w+)/.exec(text)?.[1] ?? "other");
    return dispatch.call(defaultCoreTransport, request);
  });
  await run();
  mock.restore();
  return methods;
}

const count = (methods: readonly string[], method: string) =>
  methods.filter((called) => called === method).length;

const materialId = (index: number) =>
  `${CONTAINER_KEK_MATERIAL_ID_PREFIX}${index.toString(16).padStart(64, "0")}`;

/** A keyring sealed at `keyEpoch`, and the key that seals it. */
async function sealedAt(keyEpoch: number) {
  const entries: ContainerKekKeyringEntry[] = [];
  for (let epoch = 1; epoch < keyEpoch; epoch += 1) {
    const keyMaterial = new Uint8Array(32);
    new DataView(keyMaterial.buffer).setUint32(0, epoch);
    entries.push({ containerKeyEpochId: materialId(epoch), keyMaterial });
  }
  const successorContainerKey = crypto.getRandomValues(new Uint8Array(32));
  const keyring = await sealContainerKekKeyring({
    containerId: "container-1",
    entries,
    keyEpoch,
    successorContainerKey,
    successorContainerKeyEpochId: materialId(0),
  });
  return { entries, keyEpoch, keyring, successorContainerKey };
}

/** The epoch of a keyring whose sealed text crosses in three parts. */
const LONG_EPOCH = 2100;

function refusal(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof KeyingVerificationError) {
      return `${error.code}: ${error.message}`;
    }
    throw error;
  }
  return "accepted";
}

test("a keyring too long to cross whole is sealed, normalized, and opened in parts", async () => {
  const sealed = await sealedAt(LONG_EPOCH);
  const { keyring } = sealed;
  expect(keyring.sealed.length).toBeGreaterThan(MAX_INLINE_SEALED_LENGTH);
  expect(normalizeContainerKekKeyring(keyring)).toEqual(keyring);

  const opening = await methodsOf(async () => {
    const entries = await openContainerKekKeyring(sealed);
    expect(entries).toEqual(sealed.entries);
  });
  // The sealed text crosses once, in three parts, and is held to what the
  // keyring is and then to its key epoch by that one measure.
  expect(count(opening, "MeasureSealedContainerKekKeyringPart")).toBe(3);
  expect(count(opening, "CheckContainerKekSealedArtifact")).toBe(2);

  assertSealedContainerKekKeyringLength(keyring, LONG_EPOCH);
  expect(
    refusal(() =>
      assertSealedContainerKekKeyringLength(keyring, LONG_EPOCH + 1),
    ),
  ).toBe(
    "invalid_shape: container KEK keyring sealed length does not match its key epoch",
  );
});

test("a long keyring is hashed as the keyring it normalizes to", async () => {
  const { keyring } = await sealedAt(LONG_EPOCH);
  const hash = await computeContainerKekKeyringHash(keyring);
  expect(hash).toBe(
    await computeKeyingDomainHash("tearleads.keying.container-kek-keyring", {
      version: 1,
      sealingSuite: keyring.sealingSuite,
      containerId: keyring.containerId,
      containerKeyEpochId: keyring.containerKeyEpochId,
      iv: keyring.iv,
      sealed: keyring.sealed,
    }),
  );
  // A keyring that crosses whole is hashed by the core, to the same rule.
  const { keyring: short } = await sealedAt(3);
  expect(await computeContainerKekKeyringHash(short)).toBe(
    await computeKeyingDomainHash("tearleads.keying.container-kek-keyring", {
      ...short,
    }),
  );
  // A long keyring that is none is refused before it is hashed.
  await expect(
    computeContainerKekKeyringHash({
      ...keyring,
      sealed: `${keyring.sealed}\n`,
    }),
  ).rejects.toThrow("container KEK keyring.sealed must use canonical base64");
});

test("a long sealed text is held to base64, then to canonical base64, then to its length", async () => {
  const { keyring } = await sealedAt(LONG_EPOCH);
  const { sealed } = keyring;
  const normalized = (text: string) =>
    refusal(() => normalizeContainerKekKeyring({ ...keyring, sealed: text }));
  const at = Math.floor(sealed.length / 2);

  for (const text of [
    `${sealed.slice(0, at)}!${sealed.slice(at + 1)}`,
    `${sealed.slice(0, at)}\ud800${sealed.slice(at + 1)}`,
    `${sealed.slice(0, at)}=${sealed.slice(at + 1)}`,
    `${sealed}A`,
  ]) {
    expect(normalized(text)).toBe(
      "invalid_shape: container KEK keyring.sealed must be base64",
    );
  }
  for (const text of [
    `${sealed}\n`,
    `${sealed.slice(0, at)} ${sealed.slice(at)}`,
    sealed.replace(/=+$/, ""),
    sealed.replace(/.(=+)$/, "/$1"),
  ]) {
    expect(text).not.toBe(sealed);
    expect(normalized(text)).toBe(
      "invalid_shape: container KEK keyring.sealed must use canonical base64",
    );
    // Its length is measured in any spelling base64 decodes.
    const spelled: ContainerKekKeyring = { ...keyring, sealed: text };
    assertSealedContainerKekKeyringLength(spelled, LONG_EPOCH);
  }
  expect(normalized(sealed.slice(4))).toBe(
    "invalid_shape: container KEK keyring sealed length is not a whole entry count",
  );
  expect(
    normalized("A".repeat(MAX_SEALED_CONTAINER_KEK_KEYRING_BASE64_LENGTH + 4)),
  ).toBe(
    "invalid_shape: container KEK keyring is larger than a keying request carries",
  );
  // Text that is no base64 has no length: the platform's own error.
  expect(() =>
    assertSealedContainerKekKeyringLength(
      { ...keyring, sealed: `${sealed}A` },
      LONG_EPOCH,
    ),
  ).toThrow("The string contains invalid characters.");
});

test("text that is no base64 is measured no further", async () => {
  const text = `!${"A".repeat(4 * 65536)}`;
  const methods = await methodsOf(async () => {
    expect(measureSealedText(text).decodedBytes).toBeUndefined();
  });
  expect(methods).toEqual(["MeasureSealedContainerKekKeyringPart"]);
  expect(measureSealedText("").decodedBytes).toBe(0);
});

test("a normalized keyring and bridge hold what was read of them once", async () => {
  const { keyring } = await sealedAt(3);
  let reads = 0;
  const counting = {
    ...keyring,
    get containerId() {
      reads += 1;
      return reads === 1 ? keyring.containerId : "container-2";
    },
  };
  expect(normalizeContainerKekKeyring(counting)).toEqual(keyring);
  expect(reads).toBe(1);

  const bridge = {
    version: 1,
    wrappingSuite: "tearleads.container-kek-wrap.aes-256-gcm-predecessor-kek",
    containerId: "container-1",
    predecessorContainerKeyEpochId: materialId(1),
    successorContainerKeyEpochId: materialId(2),
    iv: keyring.iv,
    wrappedKey: "A".repeat(64),
  };
  let bridgeReads = 0;
  const countingBridge = {
    ...bridge,
    get wrappedKey() {
      bridgeReads += 1;
      return bridgeReads === 1 ? bridge.wrappedKey : "B".repeat(64);
    },
  };
  expect(normalizeContainerKekPredecessorBridge(countingBridge)).toEqual({
    ...bridge,
    version: 1,
    wrappingSuite: "tearleads.container-kek-wrap.aes-256-gcm-predecessor-kek",
  });
  expect(bridgeReads).toBe(1);
});

test("an answer that is no acceptance is a fault, not a keyring", async () => {
  const { keyring } = await sealedAt(3);
  const { dispatch } = defaultCoreTransport;
  spyOn(defaultCoreTransport, "dispatch").mockImplementation((request) => {
    const response = dispatch.call(defaultCoreTransport, request);
    // An answer with no outcome: the envelope of an empty response.
    return response.slice(0, 0);
  });
  expect(() => normalizeContainerKekKeyring(keyring)).toThrow();
});
