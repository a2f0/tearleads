import { test } from "bun:test";
import {
  PROBES,
  recordReaderCases,
  recordWith,
  TIMESTAMPS,
  valueReaderCases,
} from "./keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
  type KeyingVectorOperations,
} from "./keyingVectors.testFixtures";
import {
  assertExactKeys,
  expectedObjectKindForEventType,
  normalizeAccessEventType,
  normalizeAccessObjectKind,
  normalizeContainerAccessLevel,
  normalizeContainerGrantSubjectType,
  normalizeContentObjectKind,
  normalizeContentRecordEncryptionSuite,
  normalizeKekRecipientKind,
  normalizeManagedPrincipalKind,
  normalizeSortedUniqueArray,
  normalizeUniqueSortedStrings,
  readContentRecordId,
  readHashArray,
  readHashString,
  readNonNegativeInteger,
  readNullableHashString,
  readNullableString,
  readPositiveInteger,
  readSignedAt,
  readString,
  readStringArray,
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
 * `keying/signed_name.rs`). Both sides stay: the TypeScript verifiers not yet
 * ported read with these, so the files hold the two sets of readers together.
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
  readNullableString,
  readHashString,
  readNullableHashString,
  readContentRecordId,
  readPositiveInteger,
  readNonNegativeInteger,
  readSignedAt,
  readStringArray,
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
  ...TIMESTAMPS.map((timestamp) => ({
    name: `readSignedAt of ${JSON.stringify(timestamp)}`,
    op: "readSignedAt",
    args: { record: { field: timestamp }, key: "field", label: "thing" },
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

const SORTED_SETS: readonly (readonly [string, readonly string[]])[] = [
  ["nothing", []],
  ["one string", ["a"]],
  ["strings out of order", ["b", "a", "c"]],
  ["a repeated string", ["b", "a", "b"]],
  ["an astral string and a private use one", ["\ue000", "\u{1f600}", "z"]],
  ["a string and its prefix", ["ab", "a", ""]],
  ["strings that differ in case", ["B", "a", "A", "b"]],
  // The core holds a stand-in for a lone surrogate. These are told apart, and
  // ordered, only by what the strings are.
  ["two strings with different lone surrogates", ["a\ud801", "a\ud800"]],
  ["a lone surrogate and what stands in for it", ["a\ufffd", "a\ud800"]],
  ["one string with a lone surrogate, twice", ["a\ud800", "a\ud800"]],
  [
    "a lone surrogate between astral and private use strings",
    ["\ue000", "\ud800", "\u{1f600}", "z"],
  ],
];

const ITEM_SETS: readonly (readonly [string, readonly unknown[]])[] = [
  ["nothing", []],
  [
    "items out of order",
    [
      { id: "b", rank: 2 },
      { id: "a", rank: 1 },
    ],
  ],
  [
    "items with one key",
    [
      { id: "a", rank: 2 },
      { id: "a", rank: 1 },
    ],
  ],
  [
    "an item that is refused",
    [
      { id: "b", rank: 0 },
      { id: "", rank: 1 },
    ],
  ],
  ["an item that is not an object", [{ id: "b", rank: 2 }, "a"]],
  ["an undefined item", [{ id: "b", rank: 2 }, undefined]],
  [
    "keys with different lone surrogates",
    [
      { id: "a\ud801", rank: 1 },
      { id: "a\ud800", rank: 2 },
    ],
  ],
  [
    "a key with a lone surrogate and what stands in for it",
    [
      { id: "a\ufffd", rank: 1 },
      { id: "a\ud800", rank: 2 },
    ],
  ],
  [
    "one key with a lone surrogate, twice",
    [
      { id: "a\ud800", rank: 1 },
      { id: "a\ud800", rank: 2 },
    ],
  ],
  [
    "astral and private use keys",
    [
      { id: "\ue000", rank: 1 },
      { id: "\u{1f600}", rank: 2 },
    ],
  ],
];

function normalizeItem(value: unknown): { id: string; rank: number } {
  const record = assertExactKeys(value, ["id", "rank"], "item");
  return {
    id: readString(record, "id", "item"),
    rank: readPositiveInteger(record, "rank", "item"),
  };
}

const setCases: KeyingVectorCase[] = [
  ...SORTED_SETS.map(([name, values]) => ({
    name: `normalizeUniqueSortedStrings of ${name}`,
    op: "normalizeUniqueSortedStrings",
    args: { values, label: "things" },
  })),
  ...ITEM_SETS.map(([name, values]) => ({
    name: `normalizeSortedUniqueArray of ${name}`,
    op: "normalizeSortedUniqueArray",
    args: { values, label: "items" },
  })),
];

const setOperations: KeyingVectorOperations = {
  normalizeUniqueSortedStrings: (args: {
    values: readonly string[];
    label: string;
  }) => normalizeUniqueSortedStrings(args.values, args.label),
  normalizeSortedUniqueArray: (args: {
    values: readonly unknown[];
    label: string;
  }) =>
    normalizeSortedUniqueArray(
      args.values,
      normalizeItem,
      (item) => item.id,
      args.label,
    ),
};

const ENUM_NORMALIZERS = {
  normalizeAccessEventType,
  normalizeAccessObjectKind,
  normalizeManagedPrincipalKind,
  normalizeKekRecipientKind,
  normalizeContentObjectKind,
  normalizeContentRecordEncryptionSuite,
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
  ...[...EVENT_TYPES, ...LATER_EVENT_TYPES].map((eventType) => ({
    name: `expectedObjectKindForEventType of ${eventType}`,
    op: "expectedObjectKindForEventType",
    args: { eventType },
  })),
];

const enumOperations: KeyingVectorOperations = {
  ...Object.fromEntries(
    Object.entries(ENUM_NORMALIZERS).map(([name, normalize]) => [
      name,
      valueReader(normalize),
    ]),
  ),
  expectedObjectKindForEventType: (args: {
    eventType: (typeof EVENT_TYPES | typeof LATER_EVENT_TYPES)[number];
  }) => expectedObjectKindForEventType(args.eventType),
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
  );
});

test("the set normalizers answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "foundation/sets.jsonl",
    [
      "normalizeUniqueSortedStrings and normalizeSortedUniqueArray.",
      RECORDED_FROM,
    ],
    setCases,
    setOperations,
  );
});

test("the enum readers answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "foundation/enums.jsonl",
    ["The enum readers of shared.ts.", RECORDED_FROM],
    enumCases,
    enumOperations,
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
