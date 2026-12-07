import { test } from "bun:test";
import { fieldProbeCases } from "../core/keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import { computeAccessManifestHash, verifyAccessManifest } from "./accessEvent";
import { verifyAccessManifestSnapshot } from "./accessManifestSnapshot";
import type { AccessManifest } from "./accessManifestTypes";
import type { VerifyAccessManifestInput } from "./accessManifestVerificationTypes";

const HASH = "accessManifestHash";
const SNAPSHOT = "verifyAccessManifestSnapshot";
const VERIFY = "verifyAccessManifest";

const hash = (byte: string) => byte.repeat(32);

const principalHead = (principalId: string) => ({
  principalType: "group",
  principalId,
  version: 3,
  keyEpoch: 2,
  stateHash: hash("ab"),
  keyFingerprint: hash("cd"),
});

const userHead = (userId: string) => ({
  userId,
  userDeviceStateHash: hash("ef"),
  userKeyEpoch: 1,
  keyFingerprint: hash("12"),
});

const manifest = {
  version: 1,
  objectKind: "container",
  objectId: "container-1",
  organizationId: "organization-1",
  epoch: 2,
  previousManifestHash: hash("b1"),
  eventHash: hash("e2"),
  structuralHash: hash("51"),
  grantRoot: hash("61"),
  referencedPrincipalHeads: [
    principalHead("group-2"),
    principalHead("group-1"),
  ],
  referencedUserDeviceHeads: [userHead("user-2"), userHead("user-1")],
  keyTargetHash: hash("71"),
};

const MANIFESTS: readonly (readonly [string, unknown])[] = [
  ["a manifest", manifest],
  ["a first manifest", { ...manifest, epoch: 1, previousManifestHash: null }],
  [
    "a manifest with its keys in another order",
    Object.fromEntries(Object.entries(manifest).reverse()),
  ],
  [
    "a manifest with its heads in order",
    {
      ...manifest,
      referencedPrincipalHeads: [
        ...manifest.referencedPrincipalHeads,
      ].reverse(),
      referencedUserDeviceHeads: [
        ...manifest.referencedUserDeviceHeads,
      ].reverse(),
    },
  ],
  [
    "a manifest without heads",
    {
      ...manifest,
      referencedPrincipalHeads: [],
      referencedUserDeviceHeads: [],
    },
  ],
  ["a document's manifest", { ...manifest, objectKind: "document" }],
  ["a blob's manifest", { ...manifest, objectKind: "blob" }],
  ["an epoch past the safe integers", { ...manifest, epoch: 2 ** 53 }],
  [
    "a repeated principal head",
    {
      ...manifest,
      referencedPrincipalHeads: [principalHead("g"), principalHead("g")],
    },
  ],
  [
    "a repeated user head",
    { ...manifest, referencedUserDeviceHeads: [userHead("u"), userHead("u")] },
  ],
  [
    "a user head past the last key epoch",
    {
      ...manifest,
      referencedUserDeviceHeads: [{ ...userHead("u"), userKeyEpoch: 4097 }],
    },
  ],
  [
    "principal heads that are no array and a wrong version",
    { ...manifest, referencedPrincipalHeads: {}, version: 2 },
  ],
  [
    "user heads that are no array and principal heads that are none",
    {
      ...manifest,
      referencedUserDeviceHeads: null,
      referencedPrincipalHeads: 1,
    },
  ],
  [
    "user heads that are no array and a bad principal head",
    {
      ...manifest,
      referencedUserDeviceHeads: "none",
      referencedPrincipalHeads: [1],
    },
  ],
  [
    "a bad principal head and a bad grant root",
    { ...manifest, referencedPrincipalHeads: [1], grantRoot: "nope" },
  ],
  [
    "a bad principal head and a bad user head",
    {
      ...manifest,
      referencedPrincipalHeads: [{ ...principalHead("g"), version: 0 }],
      referencedUserDeviceHeads: [1],
    },
  ],
  [
    "a repeated principal head and a bad user head",
    {
      ...manifest,
      referencedPrincipalHeads: [principalHead("g"), principalHead("g")],
      referencedUserDeviceHeads: [{ ...userHead("u"), userKeyEpoch: 0 }],
    },
  ],
  [
    "a bad user head and a bad key target hash",
    { ...manifest, referencedUserDeviceHeads: [{}], keyTargetHash: "nope" },
  ],
  [
    "a repeated user head and a bad key target hash",
    {
      ...manifest,
      referencedUserDeviceHeads: [userHead("u"), userHead("u")],
      keyTargetHash: 1,
    },
  ],
  [
    "a bad key target hash and an id with a lone surrogate",
    { ...manifest, objectId: "o\ud800", keyTargetHash: "nope" },
  ],
  ["an id with a lone surrogate", { ...manifest, organizationId: "o\ud800" }],
  [
    "head ids with lone surrogates",
    {
      ...manifest,
      referencedPrincipalHeads: [principalHead("a"), principalHead("\ud800")],
      referencedUserDeviceHeads: [userHead("\udc00")],
    },
  ],
  [
    "a user id with a lone surrogate",
    {
      ...manifest,
      referencedUserDeviceHeads: [userHead(""), userHead("\udc00")],
    },
  ],
  [
    "ids of other scripts",
    {
      ...manifest,
      objectId: "é\u{1f600}",
      referencedPrincipalHeads: [
        principalHead("\u{1f600}"),
        principalHead("￿"),
      ],
      referencedUserDeviceHeads: [userHead("\u{1f600}"), userHead("￿")],
    },
  ],
  ["a manifest with an extra key", { ...manifest, extra: 1 }],
  ["nothing", undefined],
  ["null", null],
  ["an array", [manifest]],
];

const event = {
  eventHash: manifest.eventHash,
  event: {
    objectKind: "container",
    objectId: "container-1",
    organizationId: "organization-1",
    previousManifestHash: manifest.previousManifestHash,
  },
};

const checkpointOf = (epoch: number, manifestHash: string) => ({
  objectKind: "container",
  objectId: "container-1",
  organizationId: "organization-1",
  epoch,
  manifestHash,
});

async function verifyInputs(): Promise<
  readonly (readonly [string, Record<string, unknown>])[]
> {
  const expectedManifestHash = await computeAccessManifestHash(
    manifest as AccessManifest,
  );
  const input = { manifest, expectedManifestHash, event };
  const localCheckpoint = checkpointOf(1, manifest.previousManifestHash);
  const farManifest = {
    ...manifest,
    epoch: 3,
    previousManifestHash: hash("b2"),
  };
  const far = {
    manifest: farManifest,
    expectedManifestHash: await computeAccessManifestHash(
      farManifest as AccessManifest,
    ),
    event: {
      ...event,
      event: { ...event.event, previousManifestHash: hash("b2") },
    },
    localCheckpoint,
  };
  const step = {
    checkpoint: checkpointOf(2, hash("b2")),
    manifest: { previousManifestHash: manifest.previousManifestHash },
  };
  const withEvent = (fields: Record<string, unknown>) => ({
    ...input,
    event: { ...event, event: { ...event.event, ...fields } },
  });
  return [
    ["a manifest and its event", input],
    ["another expected hash", { ...input, expectedManifestHash: hash("00") }],
    [
      "an expected hash that is no string",
      { ...input, expectedManifestHash: 1 },
    ],
    ["no expected hash", { manifest, event }],
    [
      "a bad manifest and another expected hash",
      {
        ...input,
        manifest: { ...manifest, version: 2 },
        expectedManifestHash: 1,
      },
    ],
    ["another event", { ...input, event: { ...event, eventHash: hash("00") } }],
    [
      "another expected hash and another event",
      {
        ...input,
        expectedManifestHash: hash("00"),
        event: { ...event, eventHash: 1 },
      },
    ],
    ["an event of another kind", withEvent({ objectKind: "document" })],
    ["an event of another object", withEvent({ objectId: "container-2" })],
    ["an event of another organization", withEvent({ organizationId: "o" })],
    [
      "another event of another object",
      {
        ...input,
        event: {
          eventHash: hash("00"),
          event: { ...event.event, objectId: "x" },
        },
      },
    ],
    [
      "an event with another predecessor",
      withEvent({ previousManifestHash: hash("00") }),
    ],
    [
      "an event without a predecessor",
      withEvent({ previousManifestHash: null }),
    ],
    [
      "an event with an undefined predecessor",
      withEvent({ previousManifestHash: undefined }),
    ],
    [
      "an event of another object with another predecessor",
      withEvent({ objectId: "x", previousManifestHash: null }),
    ],
    [
      "the expected predecessor",
      { ...input, expectedPreviousManifestHash: manifest.previousManifestHash },
    ],
    [
      "another expected predecessor",
      { ...input, expectedPreviousManifestHash: hash("00") },
    ],
    [
      "an expected predecessor of null",
      { ...input, expectedPreviousManifestHash: null },
    ],
    [
      "an expected predecessor that is no string",
      { ...input, expectedPreviousManifestHash: 0 },
    ],
    [
      "another expected predecessor and another expected object",
      {
        ...input,
        expectedPreviousManifestHash: null,
        expectedObject: { objectKind: "blob", objectId: "x" },
      },
    ],
    [
      "the expected object",
      {
        ...input,
        expectedObject: { objectKind: "container", objectId: "container-1" },
      },
    ],
    [
      "an expected object of another kind",
      {
        ...input,
        expectedObject: { objectKind: "blob", objectId: "container-1" },
      },
    ],
    [
      "an expected object of another id",
      { ...input, expectedObject: { objectKind: "container", objectId: "x" } },
    ],
    ["an expected object that is null", { ...input, expectedObject: null }],
    ["an empty expected object", { ...input, expectedObject: {} }],
    [
      "another expected object and a checkpoint of another object",
      {
        ...input,
        expectedObject: { objectKind: "container", objectId: "x" },
        localCheckpoint: { ...localCheckpoint, objectId: "x" },
      },
    ],
    ["the next manifest after its checkpoint", { ...input, localCheckpoint }],
    [
      "a manifest at its checkpoint",
      { ...input, localCheckpoint: checkpointOf(2, expectedManifestHash) },
    ],
    [
      "another manifest at its checkpoint's epoch",
      { ...input, localCheckpoint: checkpointOf(2, hash("00")) },
    ],
    [
      "a manifest older than its checkpoint",
      { ...input, localCheckpoint: checkpointOf(3, hash("00")) },
    ],
    [
      "a checkpoint of another object",
      { ...input, localCheckpoint: { ...localCheckpoint, objectId: "x" } },
    ],
    ["a checkpoint that is no object", { ...input, localCheckpoint: 1 }],
    [
      "a checkpoint on another branch",
      { ...input, localCheckpoint: checkpointOf(1, hash("00")) },
    ],
    ["a manifest two ahead without its path", far],
    ["a manifest two ahead", { ...far, checkpointPredecessors: [step] }],
    [
      "a manifest two ahead by another path",
      {
        ...far,
        checkpointPredecessors: [
          { ...step, manifest: { previousManifestHash: hash("00") } },
        ],
      },
    ],
    [
      "a manifest two ahead through another object",
      {
        ...far,
        checkpointPredecessors: [
          { ...step, checkpoint: { ...step.checkpoint, objectKind: "blob" } },
        ],
      },
    ],
  ];
}

const structuralCases: KeyingVectorCase[] = [
  ...MANIFESTS.map(([name, value]) => ({
    name: `${HASH} of ${name}`,
    op: HASH,
    args: { manifest: value },
  })),
  ...fieldProbeCases(HASH, "manifest", manifest),
  ...fieldProbeCases(HASH, "head", principalHead("group-1")).map((probe) => {
    const { head } = probe.args;
    return {
      ...probe,
      name: probe.name.replace(" with ", " with a principal head's "),
      args: { manifest: { ...manifest, referencedPrincipalHeads: [head] } },
    };
  }),
];

async function snapshotCases(): Promise<KeyingVectorCase[]> {
  const expectedManifestHash = await computeAccessManifestHash(
    manifest as AccessManifest,
  );
  const inputs: readonly (readonly [string, unknown])[] = [
    ["a manifest and its hash", { manifest, expectedManifestHash }],
    ["another hash", { manifest, expectedManifestHash: hash("00") }],
    ["no hash", { manifest }],
    ["a hash that is no string", { manifest, expectedManifestHash: null }],
    [
      "a bad manifest and another hash",
      { manifest: { ...manifest, epoch: 0 }, expectedManifestHash: hash("00") },
    ],
    [
      "an id with a lone surrogate and another hash",
      {
        manifest: { ...manifest, objectId: "o\ud800" },
        expectedManifestHash: hash("00"),
      },
    ],
    ["no manifest", { expectedManifestHash }],
  ];
  return inputs.map(([name, input]) => ({
    name: `${SNAPSHOT} of ${name}`,
    op: SNAPSHOT,
    args: { input },
  }));
}

test("access manifests answer as their recorded vectors say", async () => {
  const verifyCases = (await verifyInputs()).map(([name, input]) => ({
    name: `${VERIFY} of ${name}`,
    op: VERIFY,
    args: { input },
  }));
  await expectKeyingVectorFile(
    "container/access_manifest.jsonl",
    [
      "computeAccessManifestHash, verifyAccessManifestSnapshot, and",
      "verifyAccessManifest.",
      "Recorded from packages/crypto/src/keying/access at 30a318fc7,",
      "before the core replaced it, under Bun 1.4.3.",
    ],
    [...structuralCases, ...(await snapshotCases()), ...verifyCases],
    {
      [HASH]: (args: { manifest: AccessManifest }) =>
        computeAccessManifestHash(args.manifest),
      [SNAPSHOT]: async (args: {
        input: Parameters<typeof verifyAccessManifestSnapshot>[0];
      }) => {
        const result = await verifyAccessManifestSnapshot(args.input);
        if (!result.ok) throw result.error;
        const { manifest: verified, manifestHash, checkpoint } = result.value;
        return { manifest: verified, manifestHash, checkpoint };
      },
      [VERIFY]: async (args: { input: VerifyAccessManifestInput }) => {
        const result = await verifyAccessManifest(args.input);
        if (!result.ok) throw result.error;
        const { manifest: verified, manifestHash, checkpoint } = result.value;
        return { manifest: verified, manifestHash, checkpoint };
      },
    },
  );
});
