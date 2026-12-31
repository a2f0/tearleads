import { expect, test } from "bun:test";
import {
  createAccessManifestBundle,
  createContainerWriterProjectionResponse,
  createDocumentWriterProjectionResponse,
  jsonRoundTrip,
} from "../operation/openapi/openApiTestFixtures";
import {
  type ServedAccessManifestBundleWireResponse,
  toServedAccessManifestBundle,
} from "../util";
import type {
  ContainerKekWireLevel,
  ContainerWriterProjectionResponse,
} from "./containers/container";
import type { DocumentWriterProjectionResponse } from "./documents/documentMutation";
import type { HeldDirectoryPayloads } from "./policyEvidenceWire";
import {
  decodeContainerWriterProjectionBatch,
  decodeDocumentWriterProjectionBatch,
  encodeContainerWriterProjectionBatch,
  encodeDocumentWriterProjectionBatch,
} from "./writerProjectionBatchWire";
import {
  acceptDecodedProjection,
  containerKekWireLevel,
  deriveDecodedProjection,
  type HeldKekLevelDigest,
  heldBundlesUsedBy,
  heldDirectoriesUsedBy,
  heldKekLevelsUsedBy,
  isRejectedDecodedProjection,
  rejectDecodedProjection,
} from "./writerProjectionWire";

function bundle(manifestHash: string) {
  return { ...createAccessManifestBundle(), manifestHash };
}

function containerProjection(): ContainerWriterProjectionResponse {
  const fixture = createContainerWriterProjectionResponse();
  const [kek] = fixture.containerKeks;
  if (!kek) throw new Error("fixture KEK missing");
  return {
    ...fixture,
    path: [bundle("root"), bundle("leaf")],
    containerKeks: [
      { ...kek, containerManifestHistory: [bundle("root-genesis")] },
      {
        ...kek,
        containerManifestHistory: [bundle("root"), bundle("leaf-genesis")],
      },
    ],
  };
}

function documentProjection(): DocumentWriterProjectionResponse {
  const path = containerProjection();
  return {
    ...createDocumentWriterProjectionResponse(),
    authorizingContainerPaths: [path, path],
    documentContainerManifestHistory: [bundle("leaf-genesis")],
    documentManifest: bundle("document"),
    documentManifestContainerPaths: [
      [bundle("root"), bundle("leaf")],
      [bundle("root"), bundle("leaf-genesis")],
    ],
    documentManifestHistory: [bundle("document-genesis")],
  };
}

function encodeSingleContainer(
  projection: ContainerWriterProjectionResponse,
  known: ReadonlySet<string> = new Set(),
  heldLevel?: HeldKekLevelDigest,
  heldDirectories: ReadonlySet<string> = new Set(),
) {
  const { policyEvidence, ...path } = projection;
  return encodeContainerWriterProjectionBatch({
    heldDirectories,
    ...(heldLevel === undefined ? {} : { heldLevel }),
    known,
    policyEvidenceByOrganization: { [path.organizationId]: policyEvidence },
    results: [{ containerId: path.containerId, projection: path }],
  });
}

function createSingleProjectionDecoder<Projection>(
  decodeBatch: (
    value: unknown,
    held: ReadonlyMap<string, ServedAccessManifestBundleWireResponse>,
    heldLevels: ReadonlyMap<string, ContainerKekWireLevel>,
    heldDirectories: HeldDirectoryPayloads,
  ) =>
    | readonly ({ readonly projection: Projection } | { failure: unknown })[]
    | null,
) {
  return (
    value: unknown,
    held: ReadonlyMap<
      string,
      ServedAccessManifestBundleWireResponse
    > = new Map(),
    heldLevels: ReadonlyMap<string, ContainerKekWireLevel> = new Map(),
    heldDirectories: HeldDirectoryPayloads = new Map(),
  ): Projection | null => {
    const first = decodeBatch(value, held, heldLevels, heldDirectories)?.[0];
    if (!first || "failure" in first) return null;
    return first.projection;
  };
}

const decodeSingleContainer = createSingleProjectionDecoder(
  decodeContainerWriterProjectionBatch,
);

function encodeSingleDocument(
  projection: DocumentWriterProjectionResponse,
  known: ReadonlySet<string> = new Set(),
  heldLevel?: HeldKekLevelDigest,
  heldDirectories: ReadonlySet<string> = new Set(),
) {
  const { policyEvidence, ...compact } = projection;
  const organizationId =
    compact.authorizingContainerPaths[0]?.organizationId ?? "organization-1";
  return encodeDocumentWriterProjectionBatch({
    heldDirectories,
    ...(heldLevel === undefined ? {} : { heldLevel }),
    known,
    policyEvidenceByOrganization: { [organizationId]: policyEvidence },
    results: [
      {
        documentId: compact.documentId,
        organizationId,
        projection: compact,
      },
    ],
  });
}

const decodeSingleDocument = createSingleProjectionDecoder(
  decodeDocumentWriterProjectionBatch,
);

test("each distinct manifest travels once and every position cites it", () => {
  const wire = jsonRoundTrip(encodeSingleDocument(documentProjection()));
  expect(Object.keys(Reflect.get(Object(wire), "bundles")).sort()).toEqual([
    "document",
    "document-genesis",
    "leaf",
    "leaf-genesis",
    "root",
    "root-genesis",
  ]);
  const firstItem = Reflect.get(Object(wire), "results")[0]?.projection;
  expect(firstItem?.documentManifest).toBe("document");
  expect(firstItem?.documentManifestContainerPaths).toEqual([
    ["root", "leaf"],
    ["root", "leaf-genesis"],
  ]);
  expect(decodeSingleDocument(wire)).toEqual(documentProjection());
  expect(
    decodeSingleContainer(
      jsonRoundTrip(encodeSingleContainer(containerProjection())),
    ),
  ).toEqual(containerProjection());
});

test("decoded positions are independent copies of one bundle", () => {
  const decoded = decodeSingleContainer(
    jsonRoundTrip(encodeSingleContainer(containerProjection())),
  );
  const root = decoded?.path[0];
  const cited = decoded?.containerKeks[1]?.containerManifestHistory[0];
  if (!root || !cited) throw new Error("decoded positions missing");
  expect(cited).toEqual(root);
  expect(cited).not.toBe(root);
  Reflect.set(root.state, "mutated", true);
  expect(cited.state).not.toHaveProperty("mutated");
});

test("an inconsistent bundle map fails closed", () => {
  const wire = encodeSingleContainer(containerProjection());
  const { leaf, ...withoutLeaf } = wire.bundles;
  if (!leaf) throw new Error("leaf bundle missing");
  for (const bundles of [
    // A cited hash with no bundle.
    withoutLeaf,
    // A bundle stored under a key other than its manifestHash.
    { ...withoutLeaf, leaf: { ...leaf, manifestHash: "other" } },
    // A bundle no position cites.
    { ...wire.bundles, extra: bundle("extra") },
    // A wire key that names an object prototype is an ordinary uncited key.
    JSON.parse(
      `{"__proto__":${JSON.stringify(bundle("__proto__"))},${JSON.stringify(wire.bundles).slice(1)}`,
    ),
  ]) {
    expect(
      decodeSingleContainer(jsonRoundTrip({ ...wire, bundles })),
    ).toBeNull();
  }
  expect(decodeSingleContainer(jsonRoundTrip(wire))).not.toBeNull();
  // A decoded projection is not accepted as the wire shape.
  expect(decodeSingleContainer(containerProjection())).toBeNull();
});

test("a document's bundle map must cover every cited list", () => {
  const wire = encodeSingleDocument(documentProjection());
  const { "document-genesis": _history, ...withoutHistory } = wire.bundles;
  expect(
    decodeSingleDocument(jsonRoundTrip({ ...wire, bundles: withoutHistory })),
  ).toBeNull();
  const first = wire.results[0];
  if (!first || "failure" in first) throw new Error("expected item");
  expect(
    decodeSingleDocument(
      jsonRoundTrip({
        ...wire,
        results: [
          {
            ...first,
            projection: { ...first.projection, documentManifest: "missing" },
          },
        ],
      }),
    ),
  ).toBeNull();
});

test("a request's known hashes are cited but not served", () => {
  const known = new Set(["root", "leaf-genesis", "never-cited"]);
  const wire = jsonRoundTrip(encodeSingleDocument(documentProjection(), known));
  expect(Object.keys(Reflect.get(Object(wire), "bundles")).sort()).toEqual([
    "document",
    "document-genesis",
    "leaf",
    "root-genesis",
  ]);
  expect(Reflect.get(Object(wire), "omittedBundles")).toEqual([
    "root",
    "leaf-genesis",
  ]);
  // Rebuilding needs the exact bytes the request cited.
  expect(decodeSingleDocument(wire)).toBeNull();
  const held = new Map([
    ["root", toServedAccessManifestBundle(bundle("root"))],
    ["leaf-genesis", toServedAccessManifestBundle(bundle("leaf-genesis"))],
  ]);
  expect(decodeSingleDocument(wire, held)).toEqual(documentProjection());
  // A held bundle stored under another hash fills nothing.
  expect(
    decodeSingleDocument(
      wire,
      new Map([
        ...held,
        ["root", toServedAccessManifestBundle(bundle("other"))],
      ]),
    ),
  ).toBeNull();
});

test("an omission must be cited, unique, and not also served", () => {
  const wire = encodeSingleContainer(containerProjection(), new Set(["root"]));
  const held = new Map([
    ["root", toServedAccessManifestBundle(bundle("root"))],
  ]);
  expect(decodeSingleContainer(jsonRoundTrip(wire), held)).toEqual(
    containerProjection(),
  );
  for (const omittedBundles of [
    ["root", "root"],
    ["root", "uncited"],
    ["root", "leaf"],
  ]) {
    expect(
      decodeSingleContainer(
        jsonRoundTrip({ ...wire, omittedBundles }),
        new Map([
          ...held,
          ["leaf", toServedAccessManifestBundle(bundle("leaf"))],
        ]),
      ),
    ).toBeNull();
  }
  const { omittedBundles: _omitted, ...withoutOmissions } = wire;
  expect(
    decodeSingleContainer(jsonRoundTrip(withoutOmissions), held),
  ).toBeNull();
});

test("a served state omits what the bundle's signed bytes name", () => {
  const signed = {
    event: {
      body: {
        eventType: "container.grant",
        containerKeyEpochId: "epoch-1",
        containerKeyPublicKey: "public-key",
      },
      event: { signature: "signed-event" },
      eventHash: "event-hash",
    },
    manifest: {
      version: 1,
      objectKind: "container",
      objectId: "container-1",
      organizationId: "organization-1",
      epoch: 2,
      previousManifestHash: "previous-hash",
      eventHash: "event-hash",
    },
    manifestHash: "root",
  };
  const stored = {
    ...signed,
    state: {
      version: 1,
      containerId: "container-1",
      organizationId: "organization-1",
      epoch: 2,
      previousManifestHash: "previous-hash",
      eventHash: "event-hash",
      containerKeyEpochId: "epoch-1",
      containerKeyPublicKey: "public-key",
      directGrants: [],
    },
  };
  const projection = { ...containerProjection(), path: [stored] };
  const [kek] = projection.containerKeks;
  if (!kek) throw new Error("fixture KEK missing");
  projection.containerKeks = [{ ...kek, containerManifestHistory: [] }];
  const wire = jsonRoundTrip(encodeSingleContainer(projection));
  expect(Reflect.get(Reflect.get(Object(wire), "bundles"), "root")).toEqual({
    ...signed,
    state: { directGrants: [] },
  });
  expect(decodeSingleContainer(wire)?.path).toEqual([stored]);
  // The signed bytes win over a served copy of the same field.
  const forged = Object(jsonRoundTrip(wire));
  Reflect.set(forged.bundles.root.state, "containerKeyPublicKey", "forged");
  expect(decodeSingleContainer(forged)?.path).toEqual([stored]);
});

test("a projection derived from a decoded one answers for it", () => {
  const wire = encodeSingleContainer(containerProjection(), new Set(["root"]));
  const root = toServedAccessManifestBundle(bundle("root"));
  const held = new Map([["root", root]]);
  const decoded = decodeSingleContainer(jsonRoundTrip(wire), held);
  if (!decoded) throw new Error("projection did not decode");
  expect(heldBundlesUsedBy(decoded)).toEqual([root]);
  const sliced = deriveDecodedProjection(decoded, {
    ...decoded,
    path: decoded.path.slice(0, 1),
  });
  // Another projection built from the same decoded one, held elsewhere.
  const intermediate = deriveDecodedProjection(decoded, { ...decoded });
  const pathOfSlice = deriveDecodedProjection(sliced, { ...sliced });
  expect(heldBundlesUsedBy(pathOfSlice)).toEqual([root]);
  // A derived projection that no longer carries a held bundle does not
  // answer for it.
  expect(
    heldBundlesUsedBy(
      deriveDecodedProjection(decoded, {
        ...decoded,
        containerKeks: [],
        path: [],
      }),
    ),
  ).toEqual([]);
  // Refusing any derived projection refuses the decoded one a cache holds
  // and every other projection built from it.
  rejectDecodedProjection(pathOfSlice);
  expect(isRejectedDecodedProjection(decoded)).toBe(true);
  expect(isRejectedDecodedProjection(intermediate)).toBe(true);
  // Refused bytes count for the whole process, so also for other test files.
  acceptDecodedProjection(decoded);
});

test("refusing a projection refuses others rebuilt from the same held bytes", () => {
  const wire = encodeSingleContainer(containerProjection(), new Set(["root"]));
  // Bytes no other test in this file refuses.
  const root = bundle("root");
  const held = toServedAccessManifestBundle({
    ...root,
    event: { ...root.event, eventHash: "shared-held-bytes" },
  });
  const decode = () =>
    decodeSingleContainer(
      jsonRoundTrip(wire),
      new Map([["root", structuredClone(held)]]),
    );
  // Two reads, each with its own copy of the same held bundle.
  const first = decode();
  const second = decode();
  if (!first || !second) throw new Error("projection did not decode");
  expect(isRejectedDecodedProjection(second)).toBe(false);
  rejectDecodedProjection(first);
  expect(isRejectedDecodedProjection(second)).toBe(true);
  // Once a read verifies with those bytes again, others may reuse them.
  const third = decode();
  if (!third) throw new Error("projection did not decode");
  acceptDecodedProjection(third);
  expect(isRejectedDecodedProjection(decode())).toBe(false);
});

test("held KEK levels and directories track usage, derivation, rejection, and acceptance", () => {
  const base = containerProjection();
  const [kek0] = base.containerKeks;
  if (!kek0) throw new Error("fixture KEK missing");
  const levelDigest = "a".repeat(64);
  const heldLevel = containerKekWireLevel(kek0);
  const dirStateHash = "b".repeat(64);
  const heldDirectoryPayload = { ciphertext: "directory-bbbb" };
  const withDir: ContainerWriterProjectionResponse = {
    ...base,
    policyEvidence: {
      groups: [],
      organization: null,
      organizationPayloads: [
        {
          payload: heldDirectoryPayload,
          reference: {
            keyEpoch: 1,
            keyFingerprint: "fingerprint",
            principalId: base.organizationId,
            principalType: "organization",
            stateHash: dirStateHash,
            version: 1,
          },
        },
      ],
    },
  };
  const wire = encodeSingleContainer(
    withDir,
    new Set(),
    (kek) => (kek === kek0 ? levelDigest : null),
    new Set([dirStateHash]),
  );
  const decode = () =>
    decodeSingleContainer(
      jsonRoundTrip(wire),
      new Map(),
      new Map([[levelDigest, structuredClone(heldLevel)]]),
      new Map([[dirStateHash, structuredClone(heldDirectoryPayload)]]),
    );
  const first = decode();
  const second = decode();
  if (!first || !second) throw new Error("projection did not decode");
  expect(heldKekLevelsUsedBy(first)).toEqual([
    { level: heldLevel, levelDigest },
  ]);
  expect(heldDirectoriesUsedBy(first)).toEqual([
    { payload: heldDirectoryPayload, stateHash: dirStateHash },
  ]);
  const derived = deriveDecodedProjection(first, { ...first });
  expect(heldKekLevelsUsedBy(derived)).toHaveLength(1);
  expect(heldDirectoriesUsedBy(derived)).toHaveLength(1);
  expect(isRejectedDecodedProjection(second)).toBe(false);
  rejectDecodedProjection(derived);
  expect(isRejectedDecodedProjection(first)).toBe(true);
  expect(isRejectedDecodedProjection(second)).toBe(true);
  const third = decode();
  if (!third) throw new Error("projection did not decode");
  acceptDecodedProjection(third);
  expect(isRejectedDecodedProjection(decode())).toBe(false);
});
