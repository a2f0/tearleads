import { test } from "bun:test";
import {
  hash,
  ORGANIZATION,
} from "../containerAccess/containerAccessVectors.testFixtures";
import {
  fieldProbeCases,
  PROBES,
} from "../core/keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import { computeBlobAccessManifestHash } from "./blobAccessManifest";
import {
  computeBlobContentKeyTargetHash,
  deriveBlobKekTargets,
} from "./blobKeyTargets";
import {
  BLOB,
  BLOB_SCENES,
} from "./containerKekBlobTargetVectors.testFixtures";
import { DOCUMENT_SCENES } from "./containerKekTargetVectors.testFixtures";
import type {
  BlobContentKeyTarget,
  DocumentContentKeyTarget,
} from "./containerKekTypes";
import {
  type NamedScene,
  ROOT_EPOCH_1,
  ROOT_EPOCH_2,
} from "./containerKekVectors.testFixtures";
import {
  blobKekTargetEvidence,
  documentKekTargetEvidence,
} from "./contentKeyTargetEvidence";
import type {
  BlobAccessManifest,
  DeriveBlobKekTargetsInput,
  DeriveDocumentKekTargetsInput,
} from "./contentKeyTargetTypes";
import {
  computeDocumentContentKeyTargetHash,
  deriveDocumentKekTargets,
} from "./documentKeyTargets";

const DOCUMENT_HASH = "computeDocumentContentKeyTargetHash";
const BLOB_HASH = "computeBlobContentKeyTargetHash";
const MANIFEST_HASH = "computeBlobAccessManifestHash";
const DERIVE_DOCUMENT = "deriveDocumentKekTargets";
const DERIVE_BLOB = "deriveBlobKekTargets";

type Named = readonly (readonly [string, unknown])[];

const named = (op: string, argument: string, values: Named) =>
  values.map(
    ([name, value]): KeyingVectorCase => ({
      name: `${op} of ${name}`,
      op,
      args: { [argument]: value },
    }),
  );

const target = {
  containerId: "container-a",
  containerManifestHash: hash("a1"),
  containerKeyEpochId: ROOT_EPOCH_1,
  containerKeyEpoch: 1,
};
const other = {
  containerId: "container-b",
  containerManifestHash: hash("b1"),
  containerKeyEpochId: ROOT_EPOCH_2,
  containerKeyEpoch: 2,
};

/** Lists of targets, each made of `extra` and a container KEK target. */
const targetLists = (extra: Record<string, unknown>): Named => {
  const first = { ...target, ...extra };
  const second = { ...other, ...extra };
  return [
    ["no targets", []],
    ["one target", [first]],
    ["targets in order", [first, second]],
    ["targets out of order", [second, first]],
    [
      "targets with their keys in another order",
      [Object.fromEntries(Object.entries(first).reverse())],
    ],
    ["a target twice", [first, first]],
    [
      "two targets of one container and key epoch",
      [first, { ...first, containerManifestHash: hash("c9") }],
    ],
    [
      "two targets whose keys join to one text",
      [
        { ...first, containerId: "a:b", containerKeyEpochId: "c" },
        { ...first, containerId: "a", containerKeyEpochId: "b:c" },
      ],
    ],
    ["a bad target after a target twice", [first, first, {}]],
    ["a target that is no object", ["container-a"]],
    ["a target with a field too many", [{ ...first, extra: 1 }]],
    [
      "a target at the largest safe epoch",
      [{ ...first, containerKeyEpoch: Number.MAX_SAFE_INTEGER }],
    ],
    [
      "a target whose container id is not well-formed",
      [{ ...first, containerId: "a\ud800" }],
    ],
    [
      "a target whose key epoch id is not well-formed",
      [{ ...first, containerKeyEpochId: "a\ud800" }],
    ],
  ];
};

/** Each field of a target probed, in a list after a target that is one. */
const targetProbes = (op: string, probed: Record<string, unknown>) =>
  fieldProbeCases(op, "target", probed).map(
    ({ name, args: { target: probe } }): KeyingVectorCase => ({
      name,
      op,
      args: { targets: [{ ...probed, ...other }, probe] },
    }),
  );

const blobExtra = { bindingId: "binding-1", documentId: "document-1" };

const manifest = {
  version: 1,
  blobId: BLOB,
  organizationId: ORGANIZATION,
  activeBindingIds: ["binding-1", "binding-2"],
  documentManifestHashes: [hash("d1"), hash("d2")],
  linkedContainerManifestHashes: [hash("a1"), hash("b1")],
  linkedContainerKeyEpochIds: [ROOT_EPOCH_1, ROOT_EPOCH_2].sort(),
  blobKeyTargetHash: hash("f1"),
};
const LISTS = [
  "activeBindingIds",
  "documentManifestHashes",
  "linkedContainerManifestHashes",
  "linkedContainerKeyEpochIds",
] as const;

const MANIFESTS: Named = [
  ["a manifest", manifest],
  [
    "a manifest with its keys in another order",
    Object.fromEntries(Object.entries(manifest).reverse()),
  ],
  ["a manifest with a field too many", { ...manifest, extra: 1 }],
  ["a manifest of version 2", { ...manifest, version: 2 }],
  [
    "a manifest with empty lists",
    Object.fromEntries([
      ...Object.entries(manifest),
      ...LISTS.map((list) => [list, []]),
    ]),
  ],
  ...LISTS.flatMap((list): Named => {
    const [first, second] = manifest[list];
    return [
      [
        `a manifest with ${list} out of order`,
        { ...manifest, [list]: [second, first] },
      ],
      [
        `a manifest with one of ${list} twice`,
        { ...manifest, [list]: [first, first] },
      ],
      [
        `a manifest with one of ${list} empty`,
        { ...manifest, [list]: [first, ""] },
      ],
      [
        `a manifest with one of ${list} that is no hash`,
        { ...manifest, [list]: ["nope", first] },
      ],
      [
        `a manifest with one of ${list} twice and one that is no hash`,
        { ...manifest, [list]: ["nope", "nope"] },
      ],
      [
        `a manifest with one of ${list} an uppercase hash`,
        { ...manifest, [list]: [hash("AB")] },
      ],
      [
        `a manifest with one of ${list} not well-formed`,
        { ...manifest, [list]: ["a\ud800"] },
      ],
    ];
  }),
  [
    "a manifest of a blob whose id is not well-formed",
    { ...manifest, blobId: "b\ud800" },
  ],
];

/**
 * A scene as a vector holds it: what the derivation is handed, as `input`,
 * and what of the verified values in it crosses into the core, as `crossing`.
 */
const sceneCases = (
  op: string,
  scenes: readonly NamedScene[],
  evidence: (input: never) => unknown,
) =>
  scenes.map(
    ([name, scene]): KeyingVectorCase => ({
      name: `${op} of ${name}`,
      op,
      args: { input: scene, crossing: evidence(scene as never) },
    }),
  );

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

test("content-key targets answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "container/container_kek_targets.jsonl",
    [
      "The content-key targets of a document and of a blob: their hashes, the",
      "hash of a blob access manifest, and their derivations. For a",
      "derivation, `input` is what it is handed and `crossing` what the core",
      "reads of the verified values in it.",
      "Recorded from packages/crypto/src/keying/containerKek at e7f53a4d9,",
      "before the core replaced it, under Bun 1.4.3.",
    ],
    [
      ...named(DOCUMENT_HASH, "targets", targetLists({})),
      ...targetProbes(DOCUMENT_HASH, target),
      ...named(BLOB_HASH, "targets", targetLists(blobExtra)),
      ...named(BLOB_HASH, "targets", [
        [
          "two targets of one binding whose keys join to one text",
          [
            { ...target, bindingId: "a:b", documentId: "c" },
            { ...target, bindingId: "a", documentId: "b:c" },
          ],
        ],
        [
          "targets that order by binding before container",
          [
            { ...target, ...blobExtra, bindingId: "binding-2" },
            { ...other, ...blobExtra },
          ],
        ],
        ["a document's target", [target]],
      ]),
      ...targetProbes(BLOB_HASH, { ...target, ...blobExtra }),
      ...named(MANIFEST_HASH, "manifest", MANIFESTS),
      ...valueProbes(MANIFEST_HASH, "manifest", "a manifest"),
      ...fieldProbeCases(MANIFEST_HASH, "manifest", manifest),
      ...sceneCases(
        DERIVE_DOCUMENT,
        DOCUMENT_SCENES,
        documentKekTargetEvidence,
      ),
      ...sceneCases(DERIVE_BLOB, BLOB_SCENES, blobKekTargetEvidence),
    ],
    {
      [DOCUMENT_HASH]: (args: { targets: DocumentContentKeyTarget[] }) =>
        computeDocumentContentKeyTargetHash(args.targets),
      [BLOB_HASH]: (args: { targets: BlobContentKeyTarget[] }) =>
        computeBlobContentKeyTargetHash(args.targets),
      [MANIFEST_HASH]: (args: { manifest: BlobAccessManifest }) =>
        computeBlobAccessManifestHash(args.manifest),
      [DERIVE_DOCUMENT]: async (args: {
        input: DeriveDocumentKekTargetsInput;
      }) => {
        const result = await deriveDocumentKekTargets(args.input);
        if (!result.ok) throw result.error;
        return { ...result.value };
      },
      [DERIVE_BLOB]: async (args: { input: DeriveBlobKekTargetsInput }) => {
        const result = await deriveBlobKekTargets(args.input);
        if (!result.ok) throw result.error;
        return { ...result.value };
      },
    },
  );
});
