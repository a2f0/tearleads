import { describe, expect, test } from "bun:test";
import {
  readProjectionAccessEvent,
  readProjectionAccessManifest,
} from "./keyingProjectionRecords";

class ProjectionTestError extends Error {}
const projectionTestError = (message: string) =>
  new ProjectionTestError(message);

function rejectionMessage(read: () => unknown): string {
  try {
    read();
  } catch (error) {
    if (error instanceof ProjectionTestError) return error.message;
    throw error;
  }
  throw new Error("expected the projection reader to reject");
}

function accessEvent(): Record<string, unknown> {
  return {
    version: 1,
    eventId: "event-id",
    eventType: "container.grant",
    objectKind: "container",
    objectId: "container-id",
    organizationId: "organization-id",
    previousManifestHash: null,
    dependencyManifestHashes: ["dependency-a", "dependency-b"],
    bodyHash: "body-hash",
    signerUserId: "signer-user",
    signerDeviceId: "signer-device",
    signerKeyFingerprint: "signer-fingerprint",
    signedAt: "2026-01-01T00:00:00.000Z",
    signature: "signature",
  };
}

function principalHead(): Record<string, unknown> {
  return {
    principalType: "group",
    principalId: "group-id",
    version: 2,
    keyEpoch: 3,
    stateHash: "state-hash",
    keyFingerprint: "key-fingerprint",
  };
}

function accessManifest(): Record<string, unknown> {
  return {
    version: 1,
    objectKind: "container",
    objectId: "container-id",
    organizationId: "organization-id",
    epoch: 4,
    previousManifestHash: "previous-hash",
    eventHash: "event-hash",
    structuralHash: "structural-hash",
    grantRoot: "grant-root",
    referencedPrincipalHeads: [principalHead()],
    referencedUserDeviceHeads: [],
    keyTargetHash: "key-target-hash",
  };
}

function withField(
  base: Record<string, unknown>,
  key: string,
  value: unknown,
): Record<string, unknown> {
  return { ...base, [key]: value };
}

function withoutField(
  base: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const copy = { ...base };
  Reflect.deleteProperty(copy, key);
  return copy;
}

type FieldCase = [
  name: string,
  value: Record<string, unknown>,
  message: string,
];

/** Cases of `base` with a field wrong, and the message that names it. */
function fieldCasesOf(label: string, base: () => Record<string, unknown>) {
  const reports = (
    key: string,
    fields: Record<string, unknown>,
    name: string,
  ): FieldCase => [
    name,
    { ...base(), ...fields },
    `${label}.${key} is invalid`,
  ];
  return {
    reports,
    bad: (key: string, value: unknown, name: string) =>
      reports(key, { [key]: value }, name),
    missing: (key: string): FieldCase => [
      `missing ${key}`,
      withoutField(base(), key),
      `${label}.${key} is invalid`,
    ],
  };
}

const notPlainObjects: readonly [string, unknown][] = [
  ["null", null],
  ["undefined", undefined],
  ["an array", []],
  ["a string", "event"],
  ["a number", 1],
  ["a date", new Date(0)],
  ["a class instance", new (class Event {})()],
];

describe("readProjectionAccessEvent", () => {
  const read = (value: unknown) =>
    readProjectionAccessEvent(value, "Event", projectionTestError);

  test.each(notPlainObjects)("rejects %s", (_name, value) => {
    expect(rejectionMessage(() => read(value))).toBe("Event is invalid");
  });

  const { bad, missing, reports } = fieldCasesOf("Event", accessEvent);
  const stringFields = [
    "eventId",
    "objectId",
    "organizationId",
    "bodyHash",
    "signerUserId",
    "signerDeviceId",
    "signerKeyFingerprint",
    "signedAt",
    "signature",
  ];
  const fieldCases: FieldCase[] = [
    ...stringFields.flatMap((key) => [
      missing(key),
      bad(key, "", `empty ${key}`),
      bad(key, 1, `numeric ${key}`),
      bad(key, null, `null ${key}`),
    ]),
    bad("eventType", "container.copy", "unknown eventType"),
    missing("eventType"),
    bad("objectKind", "group", "unknown objectKind"),
    bad("version", 2, "version 2"),
    bad("version", 0, "version 0"),
    bad("version", 1.5, "fractional version"),
    bad("version", "1", "string version"),
    missing("version"),
    missing("previousManifestHash"),
    bad("previousManifestHash", undefined, "undefined previousManifestHash"),
    bad("previousManifestHash", 1, "numeric previousManifestHash"),
    bad("dependencyManifestHashes", "dependency", "string dependencies"),
    bad("dependencyManifestHashes", null, "null dependencies"),
    bad("dependencyManifestHashes", ["a", 2], "numeric dependency entry"),
    missing("dependencyManifestHashes"),
    // The discriminators are checked before the fields that precede them.
    reports(
      "eventType",
      { eventType: "x", eventId: "" },
      "bad eventType and eventId",
    ),
    reports(
      "objectKind",
      { objectKind: "x", version: 2 },
      "bad objectKind and version",
    ),
    reports("version", { version: 2, eventId: "" }, "bad version and eventId"),
    reports(
      "eventId",
      { eventId: "", signature: "" },
      "bad eventId and signature",
    ),
    reports(
      "dependencyManifestHashes",
      { dependencyManifestHashes: [1], bodyHash: "" },
      "bad dependencies and bodyHash",
    ),
    reports(
      "previousManifestHash",
      { previousManifestHash: 1, dependencyManifestHashes: [1] },
      "bad previous hash and dependencies",
    ),
  ];

  test.each(fieldCases)("rejects %s", (_name, value, message) => {
    expect(rejectionMessage(() => read(value))).toBe(message);
  });

  test("rebuilds the event in field order without unknown keys", () => {
    const stored = {
      ...accessEvent(),
      previousManifestHash: "",
      dependencyManifestHashes: [""],
      extension: "ignored",
    };
    const event = read(stored);
    expect(Object.keys(event)).toEqual([
      "version",
      "eventId",
      "eventType",
      "objectKind",
      "objectId",
      "organizationId",
      "previousManifestHash",
      "dependencyManifestHashes",
      "bodyHash",
      "signerUserId",
      "signerDeviceId",
      "signerKeyFingerprint",
      "signedAt",
      "signature",
    ]);
    expect<unknown>(event).toEqual(withoutField(stored, "extension"));
    expect(event.dependencyManifestHashes).not.toBe(
      stored.dependencyManifestHashes,
    );
  });

  test("accepts a null-prototype record", () => {
    const stored = Object.assign(Object.create(null), accessEvent());
    expect<unknown>(read(stored)).toEqual(accessEvent());
  });
});

describe("readProjectionAccessManifest", () => {
  const read = (value: unknown) =>
    readProjectionAccessManifest(value, "Manifest", projectionTestError);

  test.each(notPlainObjects)("rejects %s", (_name, value) => {
    expect(rejectionMessage(() => read(value))).toBe("Manifest is invalid");
  });

  const { bad, missing, reports } = fieldCasesOf("Manifest", accessManifest);
  const heads = "referencedPrincipalHeads";
  const badHead = (key: string, value: unknown, name: string): FieldCase => [
    name,
    withField(accessManifest(), heads, [
      principalHead(),
      withField(principalHead(), key, value),
    ]),
    `Manifest.${heads}[1].${key} is invalid`,
  ];
  const fieldCases: FieldCase[] = [
    ...[
      "objectId",
      "organizationId",
      "eventHash",
      "structuralHash",
      "grantRoot",
      "keyTargetHash",
    ].flatMap((key) => [missing(key), bad(key, "", `empty ${key}`)]),
    bad("objectKind", "group", "objectKind"),
    bad("version", 2, "version 2"),
    bad("epoch", 0, "epoch 0"),
    bad("epoch", -1, "negative epoch"),
    bad("epoch", 1.5, "fractional epoch"),
    bad("epoch", "4", "string epoch"),
    bad("epoch", Number.POSITIVE_INFINITY, "infinite epoch"),
    bad("epoch", Number.NaN, "NaN epoch"),
    missing("previousManifestHash"),
    bad("referencedPrincipalHeads", {}, "object heads"),
    [
      "null head",
      withField(accessManifest(), heads, [null]),
      `Manifest.${heads}[0] is invalid`,
    ],
    [
      "array head",
      withField(accessManifest(), heads, [principalHead(), []]),
      `Manifest.${heads}[1] is invalid`,
    ],
    badHead("principalType", "user", "user head"),
    badHead("principalId", "", "empty head id"),
    badHead("version", 0, "head version 0"),
    badHead("keyEpoch", 2.5, "fractional key epoch"),
    [
      "missing state hash",
      withField(accessManifest(), heads, [
        withoutField(principalHead(), "stateHash"),
      ]),
      `Manifest.${heads}[0].stateHash is invalid`,
    ],
    badHead("keyFingerprint", "", "empty key fingerprint"),
    reports(
      "objectKind",
      { objectKind: "x", version: 2 },
      "bad objectKind and version",
    ),
    reports(
      "version",
      { version: 2, objectId: "" },
      "bad version and objectId",
    ),
    reports(
      "epoch",
      { epoch: 0, referencedPrincipalHeads: null },
      "bad epoch and heads",
    ),
    reports(
      "referencedPrincipalHeads",
      { referencedPrincipalHeads: null, keyTargetHash: "" },
      "bad heads and key target",
    ),
    badHead("principalType", "x", "bad head type and id"),
  ];

  test.each(fieldCases)("rejects %s", (_name, value, message) => {
    expect(rejectionMessage(() => read(value))).toBe(message);
  });

  test("keeps unsafe integer epochs the old reader accepted", () => {
    const epoch = 2 ** 60;
    expect(read(withField(accessManifest(), "epoch", epoch)).epoch).toBe(epoch);
  });

  test("rebuilds the manifest in field order without unknown keys", () => {
    const stored = {
      ...accessManifest(),
      previousManifestHash: null,
      referencedPrincipalHeads: [
        { ...principalHead(), principalType: "organization", extension: 1 },
      ],
      extension: "ignored",
    };
    const manifest = read(stored);
    const expectedManifestKeys = [
      "version",
      "objectKind",
      "objectId",
      "organizationId",
      "epoch",
      "previousManifestHash",
      "eventHash",
      "structuralHash",
      "grantRoot",
      "referencedPrincipalHeads",
      "referencedUserDeviceHeads",
      "keyTargetHash",
    ];
    expect(Object.keys(manifest)).toEqual(expectedManifestKeys);
    expect(Object.keys(manifest.referencedPrincipalHeads[0] ?? {})).toEqual([
      "principalType",
      "principalId",
      "version",
      "keyEpoch",
      "stateHash",
      "keyFingerprint",
    ]);
    expect<unknown>(manifest).toEqual({
      ...withoutField(stored, "extension"),
      referencedPrincipalHeads: [
        { ...principalHead(), principalType: "organization" },
      ],
    });
  });
});
