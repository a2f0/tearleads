import { test } from "bun:test";
import {
  type NamedVectorValue,
  namedVectorCases,
} from "../containerKek/containerKekScenario.testFixtures";
import { fieldProbeCases } from "../core/keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import { deriveDocumentContentKeyCommitment } from "./documentContentKeyCommitment";
import {
  assertSealedDocumentContentKeyKeyringLength,
  computeDocumentContentKeyKeyringHash,
  expectedSealedDocumentContentKeyKeyringBytes,
  normalizeDocumentContentKeyKeyring,
  verifyDocumentContentKeyKeyringEntry,
} from "./documentContentKeyKeyring";
import {
  computeDocumentContentKeyPredecessorBridgeHash,
  createDocumentContentKeyPredecessorBridge,
  normalizeDocumentContentKeyPredecessorBridge,
} from "./documentContentKeyPredecessor";
import type { DocumentContentKeyKeyring } from "./documentContentKeyTypes";
import {
  COMMITMENT_1,
  COMMITMENT_2,
  NOT_ARTIFACTS,
  VECTOR_DOCUMENT_ID,
  vectorBase64,
  vectorBridge,
  vectorBytes,
  vectorKeyring,
} from "./documentContentKeyVectors.testFixtures";

const KEYRING_OPS = {
  normalize: "normalizeKeyring",
  hash: "keyringHash",
  sealedLength: "sealedKeyringLength",
  sealedBytes: "expectedSealedKeyringBytes",
  entry: "verifyKeyringEntry",
} as const;
const BRIDGE_OPS = {
  normalize: "normalizeBridge",
  hash: "bridgeHash",
  create: "createBridge",
} as const;

const keyring = vectorKeyring();
const bridge = vectorBridge();

/** Spellings of bytes a reader of canonical base64 tells apart. */
function encodings(
  field: string,
  byteLength: number,
): readonly (readonly [string, string])[] {
  const canonical = vectorBase64(byteLength, 3);
  return [
    [`${field} one byte short`, vectorBase64(byteLength - 1, 3)],
    [`${field} one byte long`, vectorBase64(byteLength + 1, 3)],
    [
      `${field} with whitespace`,
      `${canonical.slice(0, 4)} ${canonical.slice(4)}`,
    ],
    [`${field} and a newline`, `${canonical}\n`],
    [
      `${field} in the URL alphabet`,
      canonical.replaceAll("+", "-").replaceAll("/", "_").replace(/^./, "-"),
    ],
    [
      `${field} without its padding`,
      vectorBase64(byteLength - 1, 3).replaceAll("=", ""),
    ],
    [
      `${field} with bits past its last byte`,
      `${vectorBase64(byteLength - 1, 3).slice(0, -2)}${"B="}`,
    ],
    [`${field} that is no base64`, "not base64!"],
    [`${field} with a lone surrogate`, `${canonical.slice(0, -1)}\ud800`],
  ];
}

function sharedArtifactPrefix(
  kind: "keyring" | "bridge",
  base: Record<string, unknown>,
  suiteField: "sealingSuite" | "wrappingSuite",
): NamedVectorValue[] {
  return [
    [
      `a ${kind} with its keys in another order`,
      Object.fromEntries(Object.entries(base).reverse()),
    ],
    [`a ${kind} with an extra key`, { ...base, extra: 1 }],
    [`a ${kind} of version 2`, { ...base, version: 2 }],
    [`a ${kind} of another suite`, { ...base, [suiteField]: "aes" }],
  ];
}

function sharedArtifactSuffix(
  kind: "keyring" | "bridge",
  base: Record<string, unknown>,
  payloadField: {
    readonly key: "sealed" | "wrappedKey";
    readonly label: string;
    readonly bytes: number;
  },
): NamedVectorValue[] {
  return [
    [
      `a ${kind} whose id has a lone surrogate`,
      { ...base, documentId: "d\ud800" },
    ],
    ...encodings("an IV", 12).map(
      ([name, iv]): NamedVectorValue => [
        `a ${kind} with ${name}`,
        { ...base, iv },
      ],
    ),
    ...encodings(payloadField.label, payloadField.bytes).map(
      ([name, value]): NamedVectorValue => [
        `a ${kind} with ${name}`,
        { ...base, [payloadField.key]: value },
      ],
    ),
    ...NOT_ARTIFACTS,
    ["an array", [base]],
  ];
}

const KEYRINGS: readonly NamedVectorValue[] = [
  ["a keyring at epoch 2", keyring],
  ["a keyring at epoch 3", vectorKeyring(3)],
  ["a keyring at epoch 40", vectorKeyring(40)],
  ...sharedArtifactPrefix("keyring", keyring, "sealingSuite"),
  ["a keyring at epoch 1", vectorKeyring(1)],
  ["a keyring past the last epoch", { ...keyring, contentKeyEpoch: 65537 }],
  [
    "a keyring at the last epoch sealed for another",
    { ...keyring, contentKeyEpoch: 65536 },
  ],
  [
    "a keyring at epoch 3 sealed for epoch 2",
    { ...keyring, contentKeyEpoch: 3 },
  ],
  [
    "a keyring at epoch 2 sealed for epoch 3",
    { ...vectorKeyring(3), contentKeyEpoch: 2 },
  ],
  [
    "a keyring with every late refusal at once",
    { ...keyring, contentKeyEpoch: 1, iv: "nope", sealed: "nope" },
  ],
  [
    "a keyring with a bad IV and a bad sealed text",
    { ...keyring, iv: "nope", sealed: "nope" },
  ],
  ...sharedArtifactSuffix("keyring", keyring, {
    key: "sealed",
    label: "a sealed text",
    bytes: 88,
  }),
];

const BRIDGES: readonly NamedVectorValue[] = [
  ["a bridge to epoch 2", bridge],
  ["a bridge to epoch 3", vectorBridge(3)],
  ["a bridge to the last epoch", vectorBridge(65536)],
  ...sharedArtifactPrefix("bridge", bridge, "wrappingSuite"),
  [
    "a bridge to epoch 1",
    { ...bridge, predecessorEpoch: 1, successorEpoch: 1 },
  ],
  ["a bridge past the last epoch", vectorBridge(65537)],
  ["a bridge that skips an epoch", { ...bridge, successorEpoch: 3 }],
  ["a bridge that goes back", { ...bridge, predecessorEpoch: 3 }],
  [
    "a bridge between one commitment",
    { ...bridge, successorCommitment: COMMITMENT_1 },
  ],
  [
    "a bridge with every late refusal at once",
    {
      ...bridge,
      successorEpoch: 5,
      successorCommitment: COMMITMENT_1,
      iv: "nope",
      wrappedKey: "nope",
    },
  ],
  [
    "a bridge between one commitment with a bad IV",
    { ...bridge, successorCommitment: COMMITMENT_1, iv: "nope" },
  ],
  [
    "a bridge with a bad IV and a bad wrapped key",
    { ...bridge, iv: "nope", wrappedKey: "nope" },
  ],
  ...sharedArtifactSuffix("bridge", bridge, {
    key: "wrappedKey",
    label: "a wrapped key",
    bytes: 48,
  }),
];

/** A keyring and the epoch its sealed text is held to. */
const SEALED_LENGTHS: readonly (readonly [string, unknown, unknown])[] = [
  ["a keyring at its epoch", keyring, 2],
  ["a longer keyring at its epoch", vectorKeyring(40), 40],
  ["a keyring at another epoch", keyring, 3],
  ["a keyring sealed for another epoch", { ...keyring, contentKeyEpoch: 3 }, 3],
  ["a keyring whose sealed text is no base64", { ...keyring, sealed: "!" }, 2],
  [
    "a keyring whose sealed text is not canonical",
    { ...keyring, sealed: `${keyring.sealed}\n` },
    2,
  ],
  [
    "a keyring that is not canonical at another epoch",
    { ...keyring, sealed: "!" },
    3,
  ],
  ["a keyring at epoch 1", vectorKeyring(1), 1],
  ["a keyring at epoch 1 held to epoch 2", vectorKeyring(1), 2],
  [
    "a keyring past the last epoch",
    { ...keyring, contentKeyEpoch: 65537 },
    65537,
  ],
  [
    "a keyring at a fraction of an epoch",
    { ...keyring, contentKeyEpoch: 2.5 },
    2.5,
  ],
  [
    "a keyring at no epoch",
    { ...keyring, contentKeyEpoch: Number.NaN },
    Number.NaN,
  ],
  [
    "a keyring at epoch zero and its negative",
    { ...keyring, contentKeyEpoch: 0 },
    -0,
  ],
];

const EPOCHS: readonly (readonly [string, number])[] = [
  ["epoch 2", 2],
  ["epoch 3", 3],
  ["the last epoch", 65536],
  ["past the last epoch", 65537],
  ["epoch 1", 1],
  ["epoch 0", 0],
  ["negative zero", -0],
  ["a negative epoch", -2],
  ["a fraction", 2.5],
  ["not a number", Number.NaN],
  ["infinity", Number.POSITIVE_INFINITY],
  ["a huge epoch", 1e300],
];

/** The key material a keyring entry and a bridge are checked with. */
const KEY_1 = vectorBytes(32, 1);
const KEY_2 = vectorBytes(32, 2);

function commitment(contentKey: Uint8Array, contentKeyEpoch: number) {
  return deriveDocumentContentKeyCommitment({
    contentKey,
    contentKeyEpoch,
    documentId: VECTOR_DOCUMENT_ID,
  });
}

interface EntryArgs {
  readonly contentKeyCommitment: string;
  readonly contentKeyEpoch: number;
  readonly expectedCommitment: string;
}

interface BridgeBindingArgs {
  readonly documentId: string;
  readonly predecessorCommitment: string;
  readonly predecessorEpoch: number;
  readonly successorCommitment: string;
  readonly successorEpoch: number;
}

async function entryCases(): Promise<KeyingVectorCase[]> {
  const honest = await commitment(KEY_1, 1);
  const entries: readonly (readonly [string, EntryArgs])[] = [
    [
      "an entry that matches",
      {
        contentKeyEpoch: 1,
        contentKeyCommitment: honest,
        expectedCommitment: honest,
      },
    ],
    ...EPOCHS.map(
      ([name, contentKeyEpoch]) =>
        [
          `an entry of ${name} that does not match`,
          {
            contentKeyEpoch,
            contentKeyCommitment: COMMITMENT_1,
            expectedCommitment: COMMITMENT_2,
          },
        ] as const,
    ),
    [
      "an entry whose commitment differs in case",
      {
        contentKeyEpoch: 1,
        contentKeyCommitment: honest,
        expectedCommitment: honest.toUpperCase(),
      },
    ],
    [
      "an entry held to a commitment with a lone surrogate",
      {
        contentKeyEpoch: 7,
        contentKeyCommitment: "c\ud800",
        expectedCommitment: "c\udc00",
      },
    ],
  ];
  // `epochText` is how JavaScript prints the entry's epoch in a refusal.
  return entries.map(([name, args]) => ({
    name: `${KEYRING_OPS.entry} of ${name}`,
    op: KEYRING_OPS.entry,
    args: { ...args, epochText: `${args.contentKeyEpoch}` },
  }));
}

async function createBridgeCases(): Promise<KeyingVectorCase[]> {
  const honest: BridgeBindingArgs = {
    documentId: VECTOR_DOCUMENT_ID,
    predecessorEpoch: 1,
    predecessorCommitment: await commitment(KEY_1, 1),
    successorEpoch: 2,
    successorCommitment: await commitment(KEY_2, 2),
  };
  const bindings: readonly (readonly [string, BridgeBindingArgs])[] = [
    ["an honest bridge", honest],
    [
      "an honest bridge to the last epoch",
      {
        ...honest,
        predecessorEpoch: 65535,
        predecessorCommitment: await commitment(KEY_1, 65535),
        successorEpoch: 65536,
        successorCommitment: await commitment(KEY_2, 65536),
      },
    ],
    ["a bridge of no document", { ...honest, documentId: "" }],
    [
      "a bridge of no document that skips an epoch",
      { ...honest, documentId: "", successorEpoch: 4 },
    ],
    [
      "a bridge to epoch 1",
      { ...honest, predecessorEpoch: 0, successorEpoch: 1 },
    ],
    [
      "a bridge past the last epoch",
      { ...honest, predecessorEpoch: 65536, successorEpoch: 65537 },
    ],
    ["a bridge that skips an epoch", { ...honest, successorEpoch: 3 }],
    [
      "a bridge between no epochs",
      { ...honest, predecessorEpoch: Number.NaN, successorEpoch: Number.NaN },
    ],
    [
      "a bridge between one commitment",
      { ...honest, successorCommitment: honest.predecessorCommitment },
    ],
    [
      "a bridge that skips an epoch between one commitment",
      {
        ...honest,
        successorEpoch: 3,
        successorCommitment: honest.predecessorCommitment,
      },
    ],
  ];
  return bindings.map(([name, args]) => ({
    name: `${BRIDGE_OPS.create} of ${name}`,
    op: BRIDGE_OPS.create,
    args: { ...args },
  }));
}

test("the keyring and bridge verifiers answer as their recorded vectors say", async () => {
  const cases: KeyingVectorCase[] = [
    ...namedVectorCases(KEYRING_OPS.normalize, "keyring", KEYRINGS),
    ...fieldProbeCases(KEYRING_OPS.normalize, "keyring", keyring),
    ...namedVectorCases(KEYRING_OPS.hash, "keyring", KEYRINGS),
    ...SEALED_LENGTHS.map(([name, value, contentKeyEpoch]) => ({
      name: `${KEYRING_OPS.sealedLength} of ${name}`,
      op: KEYRING_OPS.sealedLength,
      args: { keyring: value, contentKeyEpoch },
    })),
    ...EPOCHS.map(([name, contentKeyEpoch]) => ({
      name: `${KEYRING_OPS.sealedBytes} of ${name}`,
      op: KEYRING_OPS.sealedBytes,
      args: { contentKeyEpoch },
    })),
    ...(await entryCases()),
    ...namedVectorCases(BRIDGE_OPS.normalize, "bridge", BRIDGES),
    ...fieldProbeCases(BRIDGE_OPS.normalize, "bridge", bridge),
    ...namedVectorCases(BRIDGE_OPS.hash, "bridge", BRIDGES),
    ...(await createBridgeCases()),
  ];
  await expectKeyingVectorFile(
    "document/content_key_artifacts.jsonl",
    [
      "normalizeDocumentContentKeyKeyring, computeDocumentContentKeyKeyringHash,",
      "assertSealedDocumentContentKeyKeyringLength,",
      "expectedSealedDocumentContentKeyKeyringBytes, the commitment check of",
      "verifyDocumentContentKeyKeyringEntry,",
      "normalizeDocumentContentKeyPredecessorBridge,",
      "computeDocumentContentKeyPredecessorBridgeHash, and the epoch and",
      "commitment checks of createDocumentContentKeyPredecessorBridge. An entry",
      "and a created bridge answer `true` when accepted. Recorded from",
      "packages/crypto/src/keying/documentContentKey at 30a318fc7, before the",
      "core replaced it, under Bun 1.4.3.",
    ],
    cases,
    {
      [KEYRING_OPS.normalize]: (args: { keyring: unknown }) =>
        normalizeDocumentContentKeyKeyring(args.keyring),
      [KEYRING_OPS.hash]: (args: { keyring: unknown }) =>
        computeDocumentContentKeyKeyringHash(args.keyring),
      [KEYRING_OPS.sealedLength]: (args: {
        keyring: DocumentContentKeyKeyring;
        contentKeyEpoch: number;
      }) => {
        assertSealedDocumentContentKeyKeyringLength(
          args.keyring,
          args.contentKeyEpoch,
        );
        return true;
      },
      [KEYRING_OPS.sealedBytes]: (args: { contentKeyEpoch: number }) =>
        expectedSealedDocumentContentKeyKeyringBytes(args.contentKeyEpoch),
      [KEYRING_OPS.entry]: async (args: EntryArgs) => {
        await verifyDocumentContentKeyKeyringEntry({
          documentId: VECTOR_DOCUMENT_ID,
          entry: {
            contentKeyEpoch: args.contentKeyEpoch,
            contentKeyCommitment: args.contentKeyCommitment,
            keyMaterial: KEY_1,
          },
          expectedCommitment: args.expectedCommitment,
        });
        return true;
      },
      [BRIDGE_OPS.normalize]: (args: { bridge: unknown }) =>
        normalizeDocumentContentKeyPredecessorBridge(args.bridge),
      [BRIDGE_OPS.hash]: (args: { bridge: unknown }) =>
        computeDocumentContentKeyPredecessorBridgeHash(args.bridge),
      [BRIDGE_OPS.create]: async (args: BridgeBindingArgs) => {
        await createDocumentContentKeyPredecessorBridge({
          ...args,
          predecessorContentKey: KEY_1,
          successorContentKey: KEY_2,
        });
        return true;
      },
    },
  );
});
