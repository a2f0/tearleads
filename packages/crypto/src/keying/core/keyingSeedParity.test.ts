import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { computeContainerAccessStructuralHash } from "../containerAccess/containerAccessState";
import { principalHistoryIndexLeaf } from "../principalPolicyHistory/principalPolicyHistoryIndex";
import { computeDevicePairingCommitment } from "../userDeviceState/devicePairing";
import { computeContentRecordNonceDomainHash } from "../writeHeader/writeHeader";
import type { ContentRecordNonceDomain } from "../writeHeader/writeHeaderTypes";
import {
  anyText,
  canonicalJson,
  refusedValue,
} from "./canonicalJson.testFixtures";
import {
  legacyContainerAccessStructuralHash,
  legacyContentRecordNonceDomainHash,
  legacyDevicePairingCommitment,
  legacyPrincipalHistoryIndexLeaf,
} from "./legacyKeyingSeeds.testFixtures";
import { KeyingVerificationError } from "./verificationError";

/*
 * The keying hashes `@tearleads/core` computes are held to the TypeScript
 * they replaced, kept in legacyKeyingSeeds.testFixtures.ts: the same digest
 * for what it accepted, and the same error, code, and message for what it
 * refused, whatever the value is.
 */

const PROPERTY_RUNS = 300;
const HASH = "ab".repeat(32);
const UUID = "123e4567-e89b-42d3-a456-426614174000";

/** The value an operation gives, or the class, code, and message it throws. */
async function outcomeOf(operation: () => unknown): Promise<unknown> {
  try {
    return { value: await operation() };
  } catch (error) {
    if (error instanceof KeyingVerificationError) {
      return { refused: [error.code, error.message] };
    }
    return { thrown: error instanceof Error ? error.message : String(error) };
  }
}

/** `depth` arrays, one inside the other. */
function nested(depth: number): unknown {
  let value: unknown = "leaf";
  for (let level = 0; level < depth; level += 1) {
    value = [value];
  }
  return value;
}

/** Anything a field might hold: what its reader wants, and what it does not. */
const fieldValue = fc.oneof(
  canonicalJson,
  refusedValue,
  anyText,
  fc.constantFrom<unknown>(
    null,
    1,
    0,
    2 ** 53,
    1e300,
    HASH,
    HASH.toUpperCase(),
    UUID,
    UUID.toUpperCase(),
    "document",
    "blob",
    "aes-256-gcm-hkdf-sha256-record-key",
    `sys_v1_${"a".repeat(43)}`,
  ),
  fc.integer({ min: 120, max: 135 }).map(nested),
);

/**
 * `valid` with some fields replaced, and now and then one left out or one
 * added. Property names are well-formed: a name with a lone surrogate is
 * tested by itself below.
 */
function mutated(
  valid: Record<string, unknown>,
): fc.Arbitrary<Record<string, unknown>> {
  const fields = Object.keys(valid);
  return fc
    .tuple(
      fc.array(fc.tuple(fc.constantFrom(...fields), fieldValue), {
        maxLength: 3,
      }),
      fc.option(fc.constantFrom(...fields), { freq: 8 }),
      fc.option(
        fc
          .string({ unit: "grapheme", maxLength: 6 })
          .filter((key) => key.isWellFormed() && key !== "__proto__"),
        { freq: 8 },
      ),
    )
    .map(([replacements, left_out, added]) => {
      const value: Record<string, unknown> = { ...valid };
      for (const [field, replacement] of replacements) {
        value[field] = replacement;
      }
      if (left_out !== null) {
        delete value[left_out];
      }
      if (added !== null) {
        value[added] = 1;
      }
      return value;
    });
}

const nonceDomain: ContentRecordNonceDomain = {
  version: 1,
  organizationId: "organization-1",
  objectKind: "document",
  objectId: "document-1",
  contentKeyEpoch: 3,
  encryptionSuite: "aes-256-gcm-hkdf-sha256-record-key",
  contentRecordId: UUID,
};

const structural = {
  parentContainerId: "container-parent",
  parentManifestHash: HASH,
  systemSlot: `sys_v1_${"A-_z0".repeat(8)}abc`,
  metadataDocumentId: "document-metadata",
};

const leafFields = {
  principalType: "group",
  principalId: "group-1",
  version: 7,
  keyEpoch: 2,
  keyFingerprint: HASH,
  stateHash: HASH,
  signature: "c2lnbmF0dXJl",
};

const pairing = {
  pairingId: "pairing-1",
  deviceId: UUID,
  signingPublicKey: "c2lnbmluZw==",
  encapsulationPublicKey: "ZW5jYXBzdWxhdGlvbg==",
};

// Each hash is typed for the artifact it reads; the property hands it more.
type Hash = (value: never) => unknown;
const SEEDS: readonly (readonly [
  string,
  Record<string, unknown>,
  Hash,
  Hash,
])[] = [
  [
    "computeContentRecordNonceDomainHash",
    { ...nonceDomain },
    computeContentRecordNonceDomainHash,
    legacyContentRecordNonceDomainHash,
  ],
  [
    "computeContainerAccessStructuralHash",
    structural,
    computeContainerAccessStructuralHash,
    legacyContainerAccessStructuralHash,
  ],
  [
    "principalHistoryIndexLeaf",
    leafFields,
    principalHistoryIndexLeaf,
    legacyPrincipalHistoryIndexLeaf,
  ],
  [
    "computeDevicePairingCommitment",
    pairing,
    computeDevicePairingCommitment,
    legacyDevicePairingCommitment,
  ],
];

/** The hashes that read a whole artifact, and those over a value's fields. */
const ARTIFACT_HASHES = SEEDS.slice(0, 2);
const FIELD_HASHES = SEEDS.slice(2);

describe("keying hashes in the core answer as their TypeScript did", () => {
  for (const [name, valid, hash, legacy] of SEEDS) {
    test(`${name} for every value`, async () => {
      expect(await outcomeOf(() => hash(valid as never))).toEqual(
        await outcomeOf(() => legacy(valid as never)),
      );
      await fc.assert(
        fc.asyncProperty(mutated(valid), async (value) => {
          expect(await outcomeOf(() => hash(value as never))).toEqual(
            await outcomeOf(() => legacy(value as never)),
          );
        }),
        { numRuns: PROPERTY_RUNS },
      );
    });
  }

  for (const [name, , hash, legacy] of ARTIFACT_HASHES) {
    test(`${name} of what is not an object`, async () => {
      for (const value of [undefined, null, 1, "text", [], new Map()]) {
        expect(await outcomeOf(() => hash(value as never))).toEqual(
          await outcomeOf(() => legacy(value as never)),
        );
      }
    });
  }

  test("a hash over a value's fields reads them from any value", async () => {
    // A field is read as a property, so a value of any kind has them or not.
    class State {
      readonly principalType = "group";
    }
    for (const value of [new State(), "text", 1, [], new Map()]) {
      for (const [, , hash, legacy] of FIELD_HASHES) {
        expect(await outcomeOf(() => hash(value as never))).toEqual(
          await outcomeOf(() => legacy(value as never)),
        );
      }
    }
    // Reading a field of nothing throws where it is read, not in the promise.
    expect(() => principalHistoryIndexLeaf(null as never)).toThrow(TypeError);
    expect(() => computeDevicePairingCommitment(undefined as never)).toThrow(
      TypeError,
    );
  });
});

describe("where the core's answer differs from the TypeScript's", () => {
  // The core spells a lone surrogate as U+FFFD, in a message as everywhere.
  test("a property name with a lone surrogate is named with U+FFFD", async () => {
    const value = { ...nonceDomain, "extra\ud800": 1 };
    const legacy = await outcomeOf(() =>
      legacyContentRecordNonceDomainHash(value),
    );
    const refused = await outcomeOf(() =>
      computeContentRecordNonceDomainHash(value as never),
    );
    expect(JSON.stringify(legacy)).toContain("extra\\ud800");
    expect(refused).toEqual(
      JSON.parse(JSON.stringify(legacy).replace("\\ud800", "\ufffd")),
    );
  });

  // An artifact is bounded where it crosses; the TypeScript hashed any size.
  test("an artifact larger than a keying request carries is refused", async () => {
    const oversized = { ...nonceDomain, organizationId: "a".repeat(64 * 1024) };
    expect(
      await outcomeOf(() => computeContentRecordNonceDomainHash(oversized)),
    ).toEqual({
      refused: [
        "invalid_shape",
        "content record nonce domain is larger than a keying request carries",
      ],
    });
    const long = "a".repeat(64 * 1024);
    const others: readonly (readonly [() => unknown, string])[] = [
      [
        () =>
          computeContainerAccessStructuralHash({
            ...structural,
            metadataDocumentId: long,
          }),
        "container access structural state",
      ],
      [
        () =>
          principalHistoryIndexLeaf({
            ...leafFields,
            signature: long,
          } as never),
        "principal history leaf",
      ],
      [
        () => computeDevicePairingCommitment({ ...pairing, pairingId: long }),
        "device pairing commitment",
      ],
    ];
    for (const [hash, label] of others) {
      expect(await outcomeOf(hash)).toEqual({
        refused: [
          "invalid_shape",
          `${label} is larger than a keying request carries`,
        ],
      });
    }
    // A shorter one crosses: the bound is on the whole text.
    const fits = { ...nonceDomain, organizationId: "a".repeat(60 * 1024) };
    expect(
      await outcomeOf(() => computeContentRecordNonceDomainHash(fits)),
    ).toEqual(await outcomeOf(() => legacyContentRecordNonceDomainHash(fits)));
  });
});
