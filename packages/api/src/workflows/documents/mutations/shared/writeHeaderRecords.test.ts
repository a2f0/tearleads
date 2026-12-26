import { describe, expect, test } from "bun:test";
import { CONTENT_RECORD_ENCRYPTION_SUITE } from "@tearleads/crypto";
import {
  readBindBodyClaim,
  readWriteHeader as readBlobWriteHeader,
  readDetachBodyClaim,
} from "../../../blobs/mutations/records";
import { BlobMutationError } from "../../../blobs/mutations/types";
import { DocumentMutationError } from "../errors";
import { readWriteHeader as readDocumentWriteHeader } from "./records";

function badRequestLabel(read: () => unknown): string {
  try {
    read();
  } catch (error) {
    const isMutationError =
      error instanceof DocumentMutationError ||
      error instanceof BlobMutationError;
    if (isMutationError && error.status === 400) {
      return `${error.constructor.name}: ${error.message}`;
    }
    throw error;
  }
  throw new Error("expected the reader to reject");
}

const REQUIRED_HEADER_STRING_DEFAULTS: readonly (readonly [string, string])[] =
  [
    ["organizationId", "organization-id"],
    ["objectId", "document-id"],
    ["accessManifestHash", "access-manifest-hash"],
    ["targetHash", "target-hash"],
    ["contentRecordId", "content-record-id"],
    ["nonceDomainHash", "nonce-domain-hash"],
    ["metadataHash", "metadata-hash"],
    ["ciphertextHash", "ciphertext-hash"],
    ["writerUserId", "writer-user"],
    ["writerDeviceId", "writer-device"],
    ["writerKeyFingerprint", "writer-fingerprint"],
    ["signedAt", "2026-01-01T00:00:00.000Z"],
    ["signature", "signature"],
  ];

const EXPECTED_HEADER_KEY_ORDER = [
  "version",
  "dependencyManifestHashes",
  "organizationId",
  "objectKind",
  "objectId",
  "accessManifestHash",
  "contentKeyEpoch",
  "targetHash",
  "encryptionSuite",
  "contentRecordId",
  "nonceDomainHash",
  "metadataHash",
  "ciphertextHash",
  "writerUserId",
  "writerDeviceId",
  "writerKeyFingerprint",
  "signedAt",
  "signature",
];

function writeHeader(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    version: 1,
    objectKind: "document",
    dependencyManifestHashes: ["dependency-hash"],
    contentKeyEpoch: 2,
    encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
    ...Object.fromEntries(REQUIRED_HEADER_STRING_DEFAULTS),
    ...overrides,
  };
}

function omitField(
  base: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(base).filter(([entryKey]) => entryKey !== key),
  );
}

type FieldMutation = readonly [string, Record<string, unknown>, string];

function buildMutationCases(
  build: (overrides?: Record<string, unknown>) => Record<string, unknown>,
  formatMessage: (field: string) => string,
  mutations: readonly FieldMutation[],
): [string, unknown, string][] {
  return mutations.map(([label, patch, field]) => [
    label,
    build(patch),
    formatMessage(field),
  ]);
}

const HEADER_FIELD_MUTATIONS: readonly [
  string,
  Record<string, unknown>,
  string,
][] = [
  ["a container objectKind", { objectKind: "container" }, "objectKind"],
  ["another suite", { encryptionSuite: "aes-cbc" }, "encryptionSuite"],
  ["version 2", { version: 2 }, "version"],
  ["epoch 0", { contentKeyEpoch: 0 }, "contentKeyEpoch"],
  ["fractional epoch", { contentKeyEpoch: 1.5 }, "contentKeyEpoch"],
  ["string epoch", { contentKeyEpoch: "2" }, "contentKeyEpoch"],
  [
    "dependency string",
    { dependencyManifestHashes: "x" },
    "dependencyManifestHashes",
  ],
  [
    "dependency entry",
    { dependencyManifestHashes: [null] },
    "dependencyManifestHashes",
  ],
  ["bad kind and suite", { objectKind: 1, encryptionSuite: 1 }, "objectKind"],
  [
    "bad suite and version",
    { encryptionSuite: 1, version: 2 },
    "encryptionSuite",
  ],
  [
    "bad version and dependencies",
    { version: 2, dependencyManifestHashes: 1 },
    "version",
  ],
  [
    "bad dependencies and organization",
    { dependencyManifestHashes: 1, organizationId: "" },
    "dependencyManifestHashes",
  ],
  [
    "bad organization and object",
    { organizationId: "", objectId: "" },
    "organizationId",
  ],
  [
    "bad manifest hash and epoch",
    { accessManifestHash: "", contentKeyEpoch: 0 },
    "accessManifestHash",
  ],
  [
    "bad epoch and target",
    { contentKeyEpoch: 0, targetHash: "" },
    "contentKeyEpoch",
  ],
];

const headerCases: [string, unknown, string][] = [
  ["null", null, "Header is invalid"],
  ["an array", [], "Header is invalid"],
  ["a date", new Date(0), "Header is invalid"],
  ...REQUIRED_HEADER_STRING_DEFAULTS.flatMap(
    ([key]): [string, unknown, string][] => [
      [
        `missing ${key}`,
        omitField(writeHeader(), key),
        `Header.${key} is invalid`,
      ],
      [`empty ${key}`, writeHeader({ [key]: "" }), `Header.${key} is invalid`],
      [`numeric ${key}`, writeHeader({ [key]: 7 }), `Header.${key} is invalid`],
    ],
  ),
  [
    "missing version",
    omitField(writeHeader(), "version"),
    "Header.version is invalid",
  ],
  ...buildMutationCases(
    writeHeader,
    (field) => `Header.${field} is invalid`,
    HEADER_FIELD_MUTATIONS,
  ),
];

describe.each([
  ["DocumentMutationError", readDocumentWriteHeader],
  ["BlobMutationError", readBlobWriteHeader],
])("%s write header reader", (errorName, read) => {
  test.each(headerCases)("rejects %s", (_name, value, message) => {
    expect(badRequestLabel(() => read(value, "Header"))).toBe(
      `${errorName}: ${message}`,
    );
  });

  test("rebuilds the header in field order without unknown keys", () => {
    const stored = writeHeader({
      objectKind: "blob",
      dependencyManifestHashes: [""],
      extension: true,
    });
    const header = read(stored, "Header");
    expect(Object.keys(header)).toEqual(EXPECTED_HEADER_KEY_ORDER);
    expect<unknown>(header).toEqual(omitField(stored, "extension"));
  });
});

function bindBody(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    bindingId: "binding-id",
    blobId: "blob-id",
    documentId: "document-id",
    documentManifestHash: "document-manifest-hash",
    expectedBindingId: null,
    slotId: "slot-id",
    ...overrides,
  };
}

const BIND_FIELD_MUTATIONS: readonly [
  string,
  Record<string, unknown>,
  string,
][] = [
  ["an empty binding id", { bindingId: "" }, "bindingId"],
  ["a numeric document id", { documentId: 1 }, "documentId"],
  ["a null slot id", { slotId: null }, "slotId"],
  ["an empty expected binding", { expectedBindingId: "" }, "expectedBindingId"],
  [
    "an empty manifest hash",
    { documentManifestHash: "" },
    "documentManifestHash",
  ],
  [
    "a bad slot and manifest",
    { slotId: "", documentManifestHash: "" },
    "slotId",
  ],
];

const bindCases: [string, unknown, string][] = [
  ["null", null, "attachment.bind body.bindingId is required"],
  ["a string", "body", "attachment.bind body.bindingId is required"],
  ["an array", [], "attachment.bind body.bindingId is required"],
  [
    "a function",
    () => bindBody(),
    "attachment.bind body.bindingId is required",
  ],
  [
    "a missing blob id",
    omitField(bindBody(), "blobId"),
    "attachment.bind body.blobId is required",
  ],
  [
    "a missing expected binding",
    omitField(bindBody(), "expectedBindingId"),
    "attachment.bind body.expectedBindingId is required",
  ],
  ...buildMutationCases(
    bindBody,
    (field) => `attachment.bind body.${field} is required`,
    BIND_FIELD_MUTATIONS,
  ),
];

const EXPECTED_BIND_CLAIM_KEYS = [
  "eventType",
  "bindingId",
  "blobId",
  "documentId",
  "slotId",
  "expectedBindingId",
  "documentManifestHash",
];

describe("attachment body claims", () => {
  test.each(bindCases)("bind rejects %s", (_name, value, message) => {
    expect(badRequestLabel(() => readBindBodyClaim(value))).toBe(
      `BlobMutationError: ${message}`,
    );
  });

  test("detach rejects a body without its manifest hash", () => {
    expect(
      badRequestLabel(() =>
        readDetachBodyClaim(omitField(bindBody(), "documentManifestHash")),
      ),
    ).toBe(
      "BlobMutationError: attachment.detach body.documentManifestHash is required",
    );
    expect(badRequestLabel(() => readDetachBodyClaim([]))).toBe(
      "BlobMutationError: attachment.detach body.bindingId is required",
    );
  });

  test("bind keeps the claim field order and drops unknown keys", () => {
    const claims = readBindBodyClaim(
      bindBody({
        expectedBindingId: "previous-binding",
        eventType: "ignored",
      }),
    );
    expect(Object.keys(claims)).toEqual(EXPECTED_BIND_CLAIM_KEYS);
    expect(claims.eventType).toBe("attachment.bind");
    expect(claims.expectedBindingId).toBe("previous-binding");
  });
});
