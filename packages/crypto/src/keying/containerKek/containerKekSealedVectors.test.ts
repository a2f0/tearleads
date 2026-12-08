import { test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  fieldProbeCases,
  PROBES,
} from "../core/keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import {
  assertSealedContainerKekKeyringLength,
  computeContainerKekKeyringHash,
  expectedSealedContainerKekKeyringBytes,
  normalizeContainerKekKeyring,
} from "./containerKekKeyring";
import {
  computeContainerKekPredecessorBridgeHash,
  normalizeContainerKekPredecessorBridge,
} from "./containerKekPredecessor";
import { measureSealedText } from "./containerKekSealedWire";
import {
  CONTAINER_KEK_KEYRING_SEAL_SUITE,
  CONTAINER_KEK_PREDECESSOR_WRAP_SUITE,
  type ContainerKekKeyring,
} from "./containerKekTypes";
import {
  ROOT_EPOCH_1,
  ROOT_EPOCH_2,
  ROOT_ID,
} from "./containerKekVectors.testFixtures";

const KEYRING = "normalizeContainerKekKeyring";
const KEYRING_HASH = "computeContainerKekKeyringHash";
const LENGTH = "assertSealedContainerKekKeyringLength";
const EXPECTED = "expectedSealedContainerKekKeyringBytes";
const BRIDGE = "normalizeContainerKekPredecessorBridge";
const BRIDGE_HASH = "computeContainerKekPredecessorBridgeHash";
const SPELLS = "sealedTextSpells";

type Named = readonly (readonly [string, unknown])[];

const named = (op: string, argument: string, values: Named) =>
  values.map(
    ([name, value]): KeyingVectorCase => ({
      name: `${op} of ${name}`,
      op,
      args: { [argument]: value },
    }),
  );

/** `length` bytes that are not all one byte, in canonical base64. */
const base64Of = (length: number) =>
  bytesToBase64(
    Uint8Array.from({ length }, (_, index) => (index * 7 + 3) % 256),
  );

/** The length of a keyring sealed over `entries` earlier epochs. */
const sealedBytes = (entries: number) => 8 + 64 * entries + 16;

const IV = base64Of(12);
const SEALED_1 = base64Of(sealedBytes(1));
const SEALED_2 = base64Of(sealedBytes(2));

const keyring = {
  version: 1,
  sealingSuite: CONTAINER_KEK_KEYRING_SEAL_SUITE,
  containerId: ROOT_ID,
  containerKeyEpochId: ROOT_EPOCH_2,
  iv: IV,
  sealed: SEALED_1,
};

/** Spellings of bytes that base64 decodes and that are not canonical. */
const loose = (text: string): Named => [
  ["with a newline after it", `${text}\n`],
  ["with a space in it", `${text.slice(0, 4)} ${text.slice(4)}`],
  ["without its padding", text.replace(/=+$/, "")],
  ["with bits past its last byte", text.replace(/.(=*)$/, "/$1")],
];

/** Texts that are no base64. */
const NOT_BASE64: Named = [
  ["that is no base64", "!!!!"],
  ["in the URL alphabet", "-_-_"],
  ["with a character too many", "AAAAA"],
  ["with padding inside", "AA=A"],
  ["with three characters of padding", "A==="],
  ["with a lone surrogate", "AAA\ud800"],
  ["with a letter that is not ASCII", "AAA\u00e9"],
];

const sealedCases = (field: "iv" | "sealed", text: string): Named => [
  ...loose(text).map(([name, value]): readonly [string, unknown] => [
    `a keyring whose ${field} is spelled ${name}`,
    { ...keyring, [field]: value },
  ]),
  ...NOT_BASE64.map(([name, value]): readonly [string, unknown] => [
    `a keyring whose ${field} is text ${name}`,
    { ...keyring, [field]: value },
  ]),
];

const KEYRINGS: Named = [
  ["a keyring of one entry", keyring],
  ["a keyring of two entries", { ...keyring, sealed: SEALED_2 }],
  [
    "a keyring with its keys in another order",
    Object.fromEntries(Object.entries(keyring).reverse()),
  ],
  ["a keyring with a field too many", { ...keyring, extra: 1 }],
  ["a keyring of version 2", { ...keyring, version: 2 }],
  ["a keyring of another suite", { ...keyring, sealingSuite: "other" }],
  [
    "a keyring of a bridge's suite",
    { ...keyring, sealingSuite: CONTAINER_KEK_PREDECESSOR_WRAP_SUITE },
  ],
  [
    "a keyring sealed at a legacy epoch id",
    { ...keyring, containerKeyEpochId: "key-epoch-2" },
  ],
  [
    "a keyring sealed at an epoch id with an uppercase hash",
    { ...keyring, containerKeyEpochId: ROOT_EPOCH_2.toUpperCase() },
  ],
  [
    "a keyring sealed at an epoch id that is not well-formed",
    { ...keyring, containerKeyEpochId: `${ROOT_EPOCH_2.slice(0, -1)}\ud800` },
  ],
  [
    "a keyring of a container whose id is not well-formed",
    { ...keyring, containerId: "a\ud800" },
  ],
  ...sealedCases("iv", IV),
  ["a keyring whose iv is 11 bytes", { ...keyring, iv: base64Of(11) }],
  ["a keyring whose iv is 13 bytes", { ...keyring, iv: base64Of(13) }],
  ["a keyring whose iv is 16 bytes", { ...keyring, iv: base64Of(16) }],
  ...sealedCases("sealed", SEALED_1),
  ["a keyring with no entry", { ...keyring, sealed: base64Of(sealedBytes(0)) }],
  [
    "a keyring one byte short of an entry",
    { ...keyring, sealed: base64Of(sealedBytes(1) - 1) },
  ],
  [
    "a keyring one byte past an entry",
    { ...keyring, sealed: base64Of(sealedBytes(1) + 1) },
  ],
  ["a keyring shorter than its header", { ...keyring, sealed: base64Of(7) }],
  ["a keyring of sixteen bytes", { ...keyring, sealed: base64Of(16) }],
  [
    "a keyring whose iv and sealed text are both wrong",
    { ...keyring, iv: base64Of(11), sealed: "!!!!" },
  ],
  [
    "a keyring whose epoch id and iv are both wrong",
    { ...keyring, containerKeyEpochId: "key-epoch-2", iv: "!!!!" },
  ],
];

const sealedAt = (sealed: unknown, keyEpoch: unknown) => ({
  keyring: { ...keyring, sealed },
  keyEpoch,
});

const LENGTHS: readonly (readonly [string, unknown])[] = [
  ["a keyring of one entry at epoch 2", sealedAt(SEALED_1, 2)],
  ["a keyring of two entries at epoch 3", sealedAt(SEALED_2, 3)],
  ["a keyring of one entry at epoch 3", sealedAt(SEALED_1, 3)],
  ["a keyring of two entries at epoch 2", sealedAt(SEALED_2, 2)],
  ["a keyring of one entry at epoch 1", sealedAt(SEALED_1, 1)],
  ["a keyring of one entry at epoch 0", sealedAt(SEALED_1, 0)],
  ["a keyring of one entry at the last epoch", sealedAt(SEALED_1, 65536)],
  ["a keyring of one entry past the last epoch", sealedAt(SEALED_1, 65537)],
  ["a keyring of one entry at a fraction of an epoch", sealedAt(SEALED_1, 2.5)],
  [
    "a keyring of one entry at an epoch that is not a number",
    sealedAt(SEALED_1, Number.NaN),
  ],
  [
    "a keyring of one entry at an endless epoch",
    sealedAt(SEALED_1, Number.POSITIVE_INFINITY),
  ],
  ["a keyring of one entry at an epoch that is text", sealedAt(SEALED_1, "2")],
  ["a keyring of one entry at no epoch", sealedAt(SEALED_1, undefined)],
  [
    "a keyring one byte short at epoch 2",
    sealedAt(base64Of(sealedBytes(1) - 1), 2),
  ],
  ["an empty sealed text at epoch 2", sealedAt("", 2)],
  ...loose(SEALED_1).flatMap(
    ([name, value]): Named => [
      [`a keyring spelled ${name} at epoch 2`, sealedAt(value, 2)],
      [`a keyring spelled ${name} at epoch 3`, sealedAt(value, 3)],
      [`a keyring spelled ${name} at epoch 1`, sealedAt(value, 1)],
    ],
  ),
  ...NOT_BASE64.flatMap(
    ([name, value]): Named => [
      [`a sealed text ${name} at epoch 2`, sealedAt(value, 2)],
      [`a sealed text ${name} at epoch 1`, sealedAt(value, 1)],
    ],
  ),
];

const EPOCHS: Named = [
  ["epoch 2", 2],
  ["epoch 3", 3],
  ["the last epoch", 65536],
  ["epoch 1", 1],
  ["epoch 0", 0],
  ["a negative epoch", -2],
  ["an epoch past the last", 65537],
  ["a fraction of an epoch", 2.5],
  ["an epoch that is not a number", Number.NaN],
  ["an endless epoch", Number.POSITIVE_INFINITY],
  ["a huge epoch", 1e300],
  ["an epoch that is text", "2"],
  ["an epoch that is null", null],
  ["no epoch", undefined],
];

const WRAPPED = base64Of(48);
const bridge = {
  version: 1,
  wrappingSuite: CONTAINER_KEK_PREDECESSOR_WRAP_SUITE,
  containerId: ROOT_ID,
  predecessorContainerKeyEpochId: ROOT_EPOCH_1,
  successorContainerKeyEpochId: ROOT_EPOCH_2,
  iv: IV,
  wrappedKey: WRAPPED,
};

const bridgeCases = (field: "iv" | "wrappedKey", text: string): Named => [
  ...loose(text).map(([name, value]): readonly [string, unknown] => [
    `a bridge whose ${field} is spelled ${name}`,
    { ...bridge, [field]: value },
  ]),
  ...NOT_BASE64.map(([name, value]): readonly [string, unknown] => [
    `a bridge whose ${field} is text ${name}`,
    { ...bridge, [field]: value },
  ]),
];

const BRIDGES: Named = [
  ["a bridge", bridge],
  [
    "a bridge with its keys in another order",
    Object.fromEntries(Object.entries(bridge).reverse()),
  ],
  ["a bridge with a field too many", { ...bridge, extra: 1 }],
  ["a bridge of version 2", { ...bridge, version: 2 }],
  ["a bridge of another suite", { ...bridge, wrappingSuite: "other" }],
  [
    "a bridge of a keyring's suite",
    { ...bridge, wrappingSuite: CONTAINER_KEK_KEYRING_SEAL_SUITE },
  ],
  [
    "a bridge from a legacy epoch id",
    { ...bridge, predecessorContainerKeyEpochId: "key-epoch-1" },
  ],
  [
    "a bridge to a legacy epoch id",
    { ...bridge, successorContainerKeyEpochId: "key-epoch-2" },
  ],
  [
    "a bridge from an epoch to itself",
    { ...bridge, predecessorContainerKeyEpochId: ROOT_EPOCH_2 },
  ],
  [
    "a bridge from a legacy epoch id to itself",
    {
      ...bridge,
      predecessorContainerKeyEpochId: "key-epoch-1",
      successorContainerKeyEpochId: "key-epoch-1",
    },
  ],
  [
    "a bridge to an epoch id that is not well-formed",
    {
      ...bridge,
      successorContainerKeyEpochId: `${ROOT_EPOCH_2.slice(0, -1)}\ud800`,
    },
  ],
  [
    "a bridge of a container whose id is not well-formed",
    { ...bridge, containerId: "a\ud800" },
  ],
  ...bridgeCases("iv", IV),
  ["a bridge whose iv is 11 bytes", { ...bridge, iv: base64Of(11) }],
  ["a bridge whose iv is 13 bytes", { ...bridge, iv: base64Of(13) }],
  ...bridgeCases("wrappedKey", WRAPPED),
  [
    "a bridge whose wrapped key is 47 bytes",
    { ...bridge, wrappedKey: base64Of(47) },
  ],
  [
    "a bridge whose wrapped key is 49 bytes",
    { ...bridge, wrappedKey: base64Of(49) },
  ],
  [
    "a bridge whose wrapped key is 32 bytes",
    { ...bridge, wrappedKey: base64Of(32) },
  ],
  [
    "a bridge to itself whose iv is wrong",
    { ...bridge, predecessorContainerKeyEpochId: ROOT_EPOCH_2, iv: "!!!!" },
  ],
  [
    "a bridge whose iv and wrapped key are both wrong",
    { ...bridge, iv: base64Of(11), wrappedKey: "!!!!" },
  ],
];

/** Texts at every edge of what base64 is, each a few characters. */
const TEXTS: readonly string[] = [
  "",
  "A",
  "AA",
  "AAA",
  "AAAA",
  "AAAAA",
  "AAAAAA",
  "AAAAAAA",
  "AAAAAAAA",
  "AA==",
  "AAA=",
  "AB==",
  "AAB=",
  "A===",
  "====",
  "=",
  "==",
  "AA=",
  "A=",
  "AAAA=",
  "AAAA==",
  "AAAA====",
  "AAAAAA==",
  "AAAAAAA=",
  "AAAAAAB=",
  "AAAAAB==",
  "AAAAAA=",
  "AA=A",
  "AA==AAAA",
  "AAA=AAAA",
  "AAAA==AA",
  "AAAAAAAAAAA=",
  "AAAAAAAAAA==",
  "AAAAAAAAAAAAAAAA",
  "AAAA AAAA",
  " AAAA",
  "AAAA ",
  "AAAA\n",
  "AAAA\r\n",
  "AAAA\tAAA=",
  "AAAA\fAA==",
  "A A A A",
  "AA= =",
  "AA = =",
  "AA== ",
  "AAAA \n AAAA",
  " ",
  "\n\n\n\n",
  "AAAA\u000b",
  "AAAA\u0000",
  "AAAA\u00a0",
  "-_-_",
  "+/+/",
  "++++////",
  "!!!!",
  "AAA\u00e9",
  "AAA\ud800",
  "AAAA\ud800AAA",
  "\ud800",
  "AAAAAAA\u{1f600}",
  "Zm9vYmFy",
  "Zm9vYmE=",
  "Zm9vYg==",
  "Zm9vYh==",
  "Zm9vYmF=",
  "Zm9vYmFyZm9vYmFyZm9vYg==",
  "Zm9vYmFyZm9vYmFyZm9vYg",
  "Zm9vYmFyZm9v YmFyZm9vYg==",
];

/**
 * What a text spells, as the core measures it in parts of four characters.
 * The vectors hold what the keyring's TypeScript read of each text with
 * `base64ToBytes` and `bytesToBase64`, before the core replaced it.
 */
function spells(text: string) {
  const { decodedBytes, measure } = measureSealedText(text, 4);
  return {
    base64: decodedBytes !== undefined,
    canonical: decodedBytes !== undefined && !measure.loose,
    decodedBytes: decodedBytes ?? null,
  };
}

const valueProbes = (op: string, argument: string, what: string) =>
  PROBES.filter(
    ([, probe]) => typeof probe !== "symbol" || probe.description === "value",
  ).map(
    ([name, probe]): KeyingVectorCase => ({
      name: `${op} of ${name} for ${what}`,
      op,
      args: { [argument]: probe },
    }),
  );

test("sealed container KEK artifacts answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "container/container_kek_sealed.jsonl",
    [
      "A sealed container KEK keyring and a predecessor bridge: their",
      "normalizers, their hashes, and the length a keyring is held to.",
      "`sealedTextSpells` is what base64 text spells, as the TypeScript's",
      "`base64ToBytes` and `bytesToBase64` say: whether it decodes, whether it",
      "is the canonical spelling, and how many bytes it is.",
      "Recorded from packages/crypto/src/keying/containerKek at e7f53a4d9,",
      "before the core replaced it, under Bun 1.4.3.",
    ],
    [
      ...named(KEYRING, "keyring", KEYRINGS),
      ...valueProbes(KEYRING, "keyring", "a keyring"),
      ...fieldProbeCases(KEYRING, "keyring", keyring),
      ...named(KEYRING_HASH, "keyring", KEYRINGS),
      ...named(LENGTH, "input", LENGTHS),
      ...named(EXPECTED, "keyEpoch", EPOCHS),
      ...named(BRIDGE, "bridge", BRIDGES),
      ...valueProbes(BRIDGE, "bridge", "a bridge"),
      ...fieldProbeCases(BRIDGE, "bridge", bridge),
      ...named(BRIDGE_HASH, "bridge", BRIDGES),
      ...TEXTS.map(
        (text, index): KeyingVectorCase => ({
          name: `${SPELLS} of text ${index}`,
          op: SPELLS,
          args: { text },
        }),
      ),
    ],
    {
      [KEYRING]: (args: { keyring: unknown }) =>
        normalizeContainerKekKeyring(args.keyring),
      [KEYRING_HASH]: (args: { keyring: unknown }) =>
        computeContainerKekKeyringHash(args.keyring),
      [LENGTH]: (args: {
        input: { keyring: ContainerKekKeyring; keyEpoch: number };
      }) => {
        assertSealedContainerKekKeyringLength(
          args.input.keyring,
          args.input.keyEpoch,
        );
        return true;
      },
      [EXPECTED]: (args: { keyEpoch: number }) =>
        expectedSealedContainerKekKeyringBytes(args.keyEpoch),
      [BRIDGE]: (args: { bridge: unknown }) =>
        normalizeContainerKekPredecessorBridge(args.bridge),
      [BRIDGE_HASH]: (args: { bridge: unknown }) =>
        computeContainerKekPredecessorBridgeHash(args.bridge),
      [SPELLS]: (args: { text: string }) => spells(args.text),
    },
  );
});
