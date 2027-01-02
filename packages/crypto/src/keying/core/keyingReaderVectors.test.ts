import { test } from "bun:test";
import {
  PROBES,
  recordReaderCases,
  recordWith,
  valueReaderCases,
} from "./keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
  type KeyingVectorOperations,
} from "./keyingVectors.testFixtures";
import {
  assertExactKeys,
  normalizeAccessEventType,
  normalizeAccessObjectKind,
  normalizeContainerAccessLevel,
  normalizeContainerGrantSubjectType,
  normalizeKekRecipientKind,
  normalizeManagedPrincipalKind,
  readHashArray,
  readHashString,
  readNonNegativeInteger,
  readNullableHashString,
  readPositiveInteger,
  readString,
  readVersion,
} from "./shared";
import {
  readAccessEventName,
  readBundleSignerDeviceId,
  readWriterDeviceId,
} from "./signedName.testFixtures";

/*
 * The readers of shared.ts and signedName.ts, recorded for their mirrors in
 * `@tearleads/core` (`keying/reader.rs`, `keying/enums.rs`, and
 * `keying/signed_name.rs`). Both sides read with these, so the files hold the
 * two sets of readers together. Only the core still has the rest.
 */

const RECORDED_FROM =
  "Recorded from packages/crypto/src/keying/core under Bun 1.4.3.";

interface RecordArgs {
  readonly record: Record<string, unknown>;
  readonly key: string;
  readonly label: string;
}

interface ValueArgs {
  readonly value: unknown;
  readonly label: string;
}

/** A reader of a record's property, as an operation on a case's arguments. */
function recordReader(
  read: (
    record: Record<string, unknown>,
    key: string,
    label: string,
  ) => unknown,
) {
  return (args: RecordArgs) => read(args.record, args.key, args.label);
}

/** A reader of a value, as an operation on a case's arguments. */
function valueReader(read: (value: unknown, label: string) => unknown) {
  return (args: ValueArgs) => read(args.value, args.label);
}

const RECORD_READERS = {
  readString,
  readHashString,
  readNullableHashString,
  readPositiveInteger,
  readNonNegativeInteger,
};

const KEY_SETS: readonly (readonly [string, unknown, readonly string[]])[] = [
  ["exactly its keys", { b: 1, a: 2 }, ["a", "b"]],
  ["its keys in another order", { a: 1, b: 2 }, ["b", "a"]],
  ["no keys of none", {}, []],
  ["a missing key", { a: 1 }, ["a", "b"]],
  ["an extra key", { a: 1, b: 2, c: 3 }, ["a", "b"]],
  ["another key", { a: 1, c: 3 }, ["a", "b"]],
  ["an undefined key", { a: 1, b: undefined }, ["a", "b"]],
  [
    "an astral key before a private use key",
    { "\ue000": 1, "\u{1f600}": 2 },
    [],
  ],
  ["a key with a lone surrogate", { a: 1, "b\ud800": 2 }, ["a"]],
  ["a symbol key", { a: 1, [Symbol("hidden")]: 2 }, ["a"]],
  [
    "a key that is not enumerable",
    Object.defineProperty({ a: 1 }, "b", { value: 2, enumerable: false }),
    ["a", "b"],
  ],
  ["a __proto__ key", JSON.parse('{"__proto__": 1}'), ["__proto__"]],
];

const readerCases: KeyingVectorCase[] = [
  ...Object.keys(RECORD_READERS).flatMap(recordReaderCases),
  ...valueReaderCases("readHashArray"),
  ...PROBES.map(([name, probe]) => ({
    name: `readVersion of ${name}`,
    op: "readVersion",
    args: { record: recordWith(probe, "version"), label: "thing" },
  })),
  ...PROBES.map(([name, probe]) => ({
    name: `assertExactKeys of ${name}`,
    op: "assertExactKeys",
    args: { value: probe, expectedKeys: ["field"], label: "thing" },
  })),
  ...KEY_SETS.map(([name, value, expectedKeys]) => ({
    name: `assertExactKeys of an object with ${name}`,
    op: "assertExactKeys",
    args: { value, expectedKeys, label: "thing" },
  })),
];

const readerOperations: KeyingVectorOperations = {
  ...Object.fromEntries(
    Object.entries(RECORD_READERS).map(([name, read]) => [
      name,
      recordReader(read),
    ]),
  ),
  readHashArray: valueReader(readHashArray),
  readVersion: (args: { record: { version: unknown }; label: string }) =>
    readVersion(args.record, args.label),
  assertExactKeys: (args: ValueArgs & { expectedKeys: readonly string[] }) =>
    assertExactKeys(args.value, args.expectedKeys, args.label),
};

const ENUM_NORMALIZERS = {
  normalizeAccessEventType,
  normalizeAccessObjectKind,
  normalizeManagedPrincipalKind,
  normalizeKekRecipientKind,
  normalizeContainerAccessLevel,
  normalizeContainerGrantSubjectType,
};

const EVENT_TYPES = [
  "attachment.bind",
  "attachment.detach",
  "container.create",
  "container.grant",
  "container.move",
  "container.recite",
  "container.rekey",
  "container.revoke",
  "document.link",
  "document.purge",
  "document.unlink",
] as const;

/** Event types that came later: last in a list, so no recorded case is renumbered. */
const LATER_EVENT_TYPES = ["container.delete"] as const;

/** Every name some enum accepts, and names none does. */
const NAMES: readonly unknown[] = [
  ...EVENT_TYPES,
  ...["blob", "container", "document", "group", "organization", "user"],
  ...["admin", "read", "write", "aes-256-gcm-hkdf-sha256-record-key"],
  ...["", "Blob", "blob ", "container.", "document.rename", "owner"],
  ...["read\ud800", null, undefined, 1, ["blob"], { name: "blob" }],
  ...LATER_EVENT_TYPES,
];

const enumCases: KeyingVectorCase[] = [
  ...Object.keys(ENUM_NORMALIZERS).flatMap((op) =>
    NAMES.map((value, index) => ({
      name: `${op} of name ${index}`,
      op,
      args: { value, label: "thing" },
    })),
  ),
];

const enumOperations: KeyingVectorOperations = {
  ...Object.fromEntries(
    Object.entries(ENUM_NORMALIZERS).map(([name, normalize]) => [
      name,
      valueReader(normalize),
    ]),
  ),
};

const SIGNED_NAMES: readonly (readonly [string, unknown])[] = [
  ...PROBES.filter(([, probe]) => typeof probe !== "string"),
  ["a name", "signing-key:abc"],
  ["a name of other scripts", "\u20ac \u00e9\u{1f600}"],
  ["an empty name", ""],
  ["the longest name", "n".repeat(128)],
  ["a name one too long", "n".repeat(129)],
  ["the longest name in astral characters", "\u{1f600}".repeat(64)],
  ["astral characters one too long", `${"\u{1f600}".repeat(64)}n`],
  ["a name with a null character", "dev\u0000ice"],
  ["a name with a newline", "dev\nice"],
  ["a name with a delete character", "dev\u007fice"],
  ["a name with a C1 control", "dev\u009fice"],
  ["a name with a lone surrogate", "dev\ud800ice"],
  ["a long name with a lone surrogate", `${"n".repeat(128)}\ud800`],
  ["a lone surrogate and a control character", "\ud800\u0000"],
];

const signedNameCases: KeyingVectorCase[] = SIGNED_NAMES.flatMap(
  ([name, probe]) => [
    {
      name: `readWriterDeviceId of ${name}`,
      op: "readWriterDeviceId",
      args: { record: recordWith(probe, "writerDeviceId") },
    },
    {
      name: `readAccessEventName of an eventId of ${name}`,
      op: "readAccessEventName",
      args: { record: recordWith(probe, "eventId"), key: "eventId" },
    },
    {
      name: `readAccessEventName of a signerDeviceId of ${name}`,
      op: "readAccessEventName",
      args: {
        record: recordWith(probe, "signerDeviceId"),
        key: "signerDeviceId",
      },
    },
    {
      name: `readBundleSignerDeviceId of ${name}`,
      op: "readBundleSignerDeviceId",
      args: { record: recordWith(probe, "signerDeviceId") },
    },
  ],
);

type NameArgs = Pick<RecordArgs, "record">;

const signedNameOperations: KeyingVectorOperations = {
  readWriterDeviceId: (args: NameArgs) => readWriterDeviceId(args.record),
  readAccessEventName: (
    args: NameArgs & { key: "eventId" | "signerDeviceId" },
  ) => readAccessEventName(args.record, args.key),
  readBundleSignerDeviceId: (args: NameArgs) =>
    readBundleSignerDeviceId(args.record),
};

test("the readers answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "foundation/readers.jsonl",
    ["The readers of shared.ts on every kind of value.", RECORDED_FROM],
    readerCases,
    readerOperations,
    {
      coreOnly: [
        "readNullableString",
        "readContentRecordId",
        "readSignedAt",
        "readStringArray",
      ],
    },
  );
});

test("the enum readers answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "foundation/enums.jsonl",
    ["The enum readers of shared.ts.", RECORDED_FROM],
    enumCases,
    enumOperations,
    {
      coreOnly: [
        "normalizeContentObjectKind",
        "normalizeContentRecordEncryptionSuite",
        "expectedObjectKindForEventType",
      ],
    },
  );
});

test("the signed name readers answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "foundation/signed_names.jsonl",
    ["The readers of signedName.ts.", RECORDED_FROM],
    signedNameCases,
    signedNameOperations,
  );
});
