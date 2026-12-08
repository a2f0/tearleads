import { expect, spyOn, test } from "bun:test";
import { defaultCoreTransport } from "@tearleads/core/wasm";
import { bytesToBase64 } from "@tearleads/encoding";
import { toFingerprint } from "../../primitives/fingerprint";
import { pqcClient } from "../../primitives/pqcClient";
import {
  ML_DSA87_PUBLIC_KEY_BYTES,
  ML_DSA87_SIGNATURE_BYTES,
} from "../../signing/generateKeyPair";
import { verifyHistorySignature } from "../../signing/verifiedHistorySignature";
import { computeAccessEventBodyHash } from "../access/accessEvent";
import { verifyDocumentLinkSetSnapshot } from "../access/accessManifestSnapshot";
import type { VerifyDocumentLinkSetManifestInput } from "../access/accessManifestVerificationTypes";
import {
  grant,
  groupHead,
  hash,
  ORGANIZATION,
  verified,
} from "../containerAccess/containerAccessVectors.testFixtures";
import { MAX_KEYING_ARTIFACT_JSON_LENGTH } from "../core/artifactJson";
import { verifyAttachmentBindingEvent } from "./attachmentAccessEvent";
import { verifyDocumentLinkSetManifest } from "./documentAccess";
import {
  DOCUMENT,
  eventOf,
  expecting,
  FIRST,
  hashesOf,
  linkBody,
  linkSet,
  manifestHashOf,
  manifestOf,
  type Scene,
  SECOND,
  stateAfter,
} from "./documentAccessVectors.testFixtures";

/*
 * What the vectors cannot hold of how a document access verification
 * crosses into `@tearleads/core`: evidence, a manifest, and a checkpoint
 * path too long to cross in its one call.
 */

type Input = VerifyDocumentLinkSetManifestInput;
type SnapshotInput = Parameters<typeof verifyDocumentLinkSetSnapshot>[0];

const LINKED = linkSet([FIRST]);
const BOTH = [FIRST, SECOND].map(({ state }) => state.containerId).sort();

/** The methods of the core that were called while `run` ran. */
async function methodsCalledBy(run: () => Promise<unknown>): Promise<string[]> {
  const methods: string[] = [];
  const original = defaultCoreTransport.dispatch.bind(defaultCoreTransport);
  const dispatch = spyOn(defaultCoreTransport, "dispatch").mockImplementation(
    (envelope) => {
      // A request names its method first: a tag, a length under 128, and
      // the name. The transport reuses the buffer, so it is read now.
      const name = envelope.subarray(2, 2 + (envelope[1] ?? 0));
      methods.push(new TextDecoder().decode(name).split("/")[1] ?? "");
      return original(envelope);
    },
  );
  try {
    await run();
    return methods;
  } finally {
    dispatch.mockRestore();
  }
}

/** A second link of the document, into `SECOND`, through `path`. */
async function linking(path: readonly unknown[], fields: Scene = {}) {
  const scene = await expecting(
    {
      event: eventOf(linkBody(SECOND), {
        previousManifestHash: LINKED.manifestHash,
        dependencyManifestHashes: hashesOf(FIRST, SECOND),
      }),
      previousManifest: LINKED,
      authorizingContainerPaths: [path],
      targetContainerPath: [SECOND],
      ...fields,
    },
    stateAfter(LINKED, BOTH),
  );
  return scene as unknown as Input;
}

const readers = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    grant("user", `reader-${String(index).padStart(60, "0")}`, "read"),
  );

/**
 * A path to the first container through two ancestors, each with so many
 * other grants that the three do not cross together.
 */
const ROOT = verified(
  {
    ...FIRST.state,
    containerId: "container-root",
    directGrants: [...readers(3500), grant("user", "alice")],
  },
  "b1",
);
const MIDDLE = verified(
  {
    ...ROOT.state,
    containerId: "container-middle",
    parentContainerId: ROOT.state.containerId,
    parentManifestHash: ROOT.manifestHash,
    directGrants: readers(3500),
  },
  "b2",
);
const LEAF = verified(
  {
    ...FIRST.state,
    parentContainerId: MIDDLE.state.containerId,
    parentManifestHash: MIDDLE.manifestHash,
    directGrants: [],
  },
  FIRST.manifestHash.slice(0, 2),
);
const CROWDED = [ROOT, MIDDLE, LEAF];

test("a path too long to cross is answered for the signer and crosses as levels", async () => {
  const dependencyManifestHashes = hashesOf(ROOT, MIDDLE, FIRST, SECOND);
  const crowded = async (signerUserId: string) => {
    const input = await linking(CROWDED);
    const event = { ...input.event.event, dependencyManifestHashes };
    return {
      ...input,
      event: { ...input.event, event: { ...event, signerUserId } },
    };
  };
  expect(JSON.stringify(CROWDED).length).toBeGreaterThan(
    MAX_KEYING_ARTIFACT_JSON_LENGTH,
  );
  const input = await crowded("alice");
  let ok = false;
  const methods = await methodsCalledBy(async () => {
    ok = (await verifyDocumentLinkSetManifest(input)).ok;
  });
  expect(ok).toBe(true);
  expect(methods.filter((method) => method.startsWith("Verify"))).toEqual([
    "VerifyDocumentLinkSetManifest",
  ]);
  expect(methods).toContain("ResolveContainerPathAccess");

  // The same path for a signer its grants do not reach is still refused.
  const refused = await verifyDocumentLinkSetManifest(await crowded("mallory"));
  expect(refused.ok ? "" : refused.error.code).toBe("unauthorized");
});

test("a path for every ancestor of a deep container crosses with its event", async () => {
  // A chain a hundred deep, and one authorizing path for each container of
  // it, as a historical reader hands them over: the paths share their
  // ancestors, which cross once.
  const chain: {
    state: Scene & { containerId: string };
    manifestHash: string;
  }[] = [ROOT];
  for (let depth = 1; depth < 99; depth += 1) {
    const parent = chain[depth - 1] ?? ROOT;
    chain.push(
      verified(
        {
          ...parent.state,
          containerId: `container-depth-${depth}`,
          parentContainerId: parent.state.containerId,
          parentManifestHash: parent.manifestHash,
          directGrants: [grant("user", "bob", "read")],
        },
        `${String(depth).padStart(2, "0")}`,
      ),
    );
  }
  const parent = chain.at(-1) ?? ROOT;
  chain.push(
    verified(
      {
        ...FIRST.state,
        parentContainerId: parent.state.containerId,
        parentManifestHash: parent.manifestHash,
        directGrants: [],
      },
      FIRST.manifestHash.slice(0, 2),
    ),
  );
  const paths = chain.map((_, depth) => chain.slice(0, depth + 1));
  const input = await linking(chain, { authorizingContainerPaths: paths });
  const event = {
    ...input.event.event,
    dependencyManifestHashes: hashesOf(...chain, SECOND),
  };
  const methods = await methodsCalledBy(async () => {
    const result = await verifyDocumentLinkSetManifest({
      ...input,
      event: { ...input.event, event },
    });
    expect(result.ok ? "" : result.error.message).toBe("");
  });
  expect(methods).toEqual(["VerifyDocumentLinkSetManifest"]);
});

/** `chains` chains of containers, each `depth` deep, under their own roots. */
function chainsOf(chains: number, depth: number) {
  return Array.from({ length: chains }, (_, chain) => {
    const path: {
      state: Scene & { containerId: string };
      manifestHash: string;
    }[] = [];
    for (let level = 0; level < depth; level += 1) {
      const parent = path.at(-1);
      path.push({
        state: {
          ...FIRST.state,
          containerId: `chain-${chain}-level-${level}`,
          parentContainerId: parent?.state.containerId ?? null,
          parentManifestHash: parent?.manifestHash ?? null,
          directGrants: level === 0 ? [grant("user", "alice")] : [],
        },
        manifestHash: (chain * depth + level + 1)
          .toString(16)
          .padStart(64, "0"),
      });
    }
    return path;
  });
}

test("the paths of a document in as many deep containers as it may be cross as hashes", async () => {
  // 64 linked containers, each 100 deep under a root of its own: 6,400
  // manifests, the most a document's events may cite.
  const paths = chainsOf(64, 100);
  const leaves = paths.map((path) => path.at(-1) ?? FIRST);
  const previous = linkSet(leaves, "d7");
  const linkedContainerIds = [...leaves, SECOND]
    .map(({ state }) => state.containerId)
    .sort();
  const scene = async (authorizing: typeof paths, signerUserId = "alice") => {
    const input = (await expecting(
      {
        event: eventOf(linkBody(SECOND), {
          previousManifestHash: previous.manifestHash,
          dependencyManifestHashes: hashesOf(...paths.flat(), SECOND),
          signerUserId,
        }),
        previousManifest: previous,
        authorizingContainerPaths: authorizing,
        targetContainerPath: [SECOND],
      },
      stateAfter(previous, linkedContainerIds),
    )) as unknown as Input;
    return input;
  };
  const refusalOf = async (input: Input) => {
    const result = await verifyDocumentLinkSetManifest(input);
    return result.ok ? "" : result.error.message;
  };
  const methods = await methodsCalledBy(async () => {
    expect(await refusalOf(await scene(paths))).toBe("");
  });
  expect(methods.filter((method) => method.startsWith("Verify"))).toEqual([
    "VerifyDocumentLinkSetManifest",
  ]);
  // A historical reader hands over a path for every cited manifest: 6,400
  // paths, each the first containers of one of the 64.
  const everyPrefix = paths.flatMap((path) =>
    path.map((_, depth) => path.slice(0, depth + 1)),
  );
  expect(await refusalOf(await scene(everyPrefix))).toBe("");

  // The same rules decide paths that cross this way.
  const unauthorized =
    "document.link existing access signer lacks write access through a signed linked container dependency";
  expect(await refusalOf(await scene(paths, "mallory"))).toBe(unauthorized);
  const [first = [], second = [], ...rest] = paths;
  const broken = [first.slice(1), second, ...rest];
  expect(await refusalOf(await scene(broken))).toBe(
    "document.link path must start at a root",
  );
  // An earlier fault of the event is still the one refused.
  const onContainer = await scene(broken);
  expect(
    await refusalOf({
      ...onContainer,
      event: {
        ...onContainer.event,
        event: { ...onContainer.event.event, objectKind: "container" },
      },
    }),
  ).toBe("document access event must target a document");
  const short = [first.slice(0, -1), second, ...rest];
  expect(await refusalOf(await scene(short))).toBe(
    "document.link authorizing path is outside the signed target scope",
  );
  expect(await refusalOf(await scene([second, ...rest]))).toBe(
    "document.link authorizing citation lacks a supplied path",
  );
  // Without the roots' grants no path allows the signer to write.
  const unrooted = paths.map(([root, ...below]) => [
    {
      ...(root ?? FIRST),
      state: { ...(root ?? FIRST).state, directGrants: [] },
    },
    ...below,
  ]);
  expect(await refusalOf(await scene(unrooted as typeof paths))).toBe(
    "document.link existing access signer lacks write access through a signed linked container dependency",
  );
}, 60_000);

test("an attachment event's paths are judged after its signature, however they cross", async () => {
  const paths = chainsOf(64, 100);
  const leaves = paths.map((path) => path.at(-1) ?? FIRST);
  const documentManifest = linkSet(leaves, "d7");
  const signerPublicKey = new Uint8Array(ML_DSA87_PUBLIC_KEY_BYTES).fill(9);
  const body = {
    eventType: "attachment.bind",
    bindingId: "binding-1",
    blobId: "blob-1",
    documentId: DOCUMENT,
    slotId: "slot-1",
    expectedBindingId: null,
    documentManifestHash: documentManifest.manifestHash,
  };
  const event = {
    version: 1,
    eventId: "event-1",
    eventType: "attachment.bind",
    objectKind: "blob",
    objectId: "blob-1",
    organizationId: ORGANIZATION,
    previousManifestHash: null,
    dependencyManifestHashes: hashesOf(documentManifest, ...paths.flat()),
    bodyHash: await computeAccessEventBodyHash(body),
    signerUserId: "alice",
    signerDeviceId: "device-1",
    signerKeyFingerprint: await toFingerprint(signerPublicKey),
    signedAt: "2026-04-25T12:00:00.000Z",
    signature: bytesToBase64(new Uint8Array(ML_DSA87_SIGNATURE_BYTES)),
  };
  const refusalOf = async (
    authorizingContainerPaths: typeof paths,
    signaturesVerify: boolean,
  ) => {
    const single = spyOn(pqcClient, "mlDsa87Verify").mockImplementation(() => ({
      $typeName: "tearleads.core.v1.MlDsa87VerifyResponse",
      valid: signaturesVerify,
    }));
    const batch = spyOn(pqcClient, "mlDsa87VerifyBatch").mockImplementation(
      (request) => ({
        $typeName: "tearleads.core.v1.MlDsa87VerifyBatchResponse",
        allValid: signaturesVerify,
        results: (request?.items ?? []).map(() => signaturesVerify),
      }),
    );
    verifyHistorySignature.clear();
    try {
      const result = await verifyAttachmentBindingEvent({
        body,
        event,
        signerPublicKey,
        documentManifest,
        authorizingContainerPaths,
      } as unknown as Parameters<typeof verifyAttachmentBindingEvent>[0]);
      return result.ok ? "" : result.error.message;
    } finally {
      single.mockRestore();
      batch.mockRestore();
      verifyHistorySignature.clear();
    }
  };
  expect(await refusalOf(paths, true)).toBe("");
  const [first = [], ...rest] = paths;
  const broken = [first.slice(1), ...rest];
  // A path that is not sound is refused only once the signature holds.
  expect(await refusalOf(broken, false)).toBe(
    "access event signature verification failed",
  );
  expect(await refusalOf(broken, true)).toBe(
    "attachment.bind path must start at a root",
  );
}, 60_000);

test("a link-set verification is one call into the core", async () => {
  const input = await linking([FIRST], {
    manifest: await manifestOf(stateAfter(LINKED, BOTH)),
    localCheckpoint: null,
  });
  const methods = await methodsCalledBy(async () => {
    expect((await verifyDocumentLinkSetManifest(input)).ok).toBe(true);
  });
  expect(methods).toEqual(["VerifyDocumentLinkSetManifest"]);
});

test("a manifest too long to cross with its event is read after it, in parts", async () => {
  const derived = await manifestOf(stateAfter(LINKED, BOTH));
  const crowded = {
    ...derived,
    referencedPrincipalHeads: Array.from({ length: 4000 }, (_, index) =>
      groupHead(`group-${String(index).padStart(8, "0")}`),
    ),
  };
  expect(JSON.stringify(crowded).length).toBeGreaterThan(
    MAX_KEYING_ARTIFACT_JSON_LENGTH,
  );
  const result = await verifyDocumentLinkSetManifest(
    await linking([FIRST], { manifest: crowded }),
  );
  // It is another manifest than the event derives, and is refused as one.
  expect(result.ok ? "" : result.error.message).toBe(
    "access manifest hash does not match expected hash",
  );
  // An event that derives another state is refused first, as it always was.
  const stale = await verifyDocumentLinkSetManifest({
    ...(await linking([FIRST], { manifest: crowded })),
    expectedManifestHash: hash("00"),
  });
  expect(stale.ok ? "" : stale.error.message).toBe(
    "document link-set manifest hash does not match derived state",
  );
});

test("a checkpoint path too long for one call is checked after it", async () => {
  const { documentId, organizationId } = stateAfter(LINKED, BOTH);
  const predecessor = {
    manifest: { previousManifestHash: null },
    checkpoint: {
      objectKind: "document",
      objectId: documentId,
      organizationId,
      epoch: 1,
      manifestHash: LINKED.manifestHash,
    },
  };
  const input = await linking([FIRST], {
    localCheckpoint: predecessor.checkpoint,
    checkpointPredecessors: Array.from({ length: 2049 }, () => predecessor),
  });
  const methods = await methodsCalledBy(async () => {
    const result = await verifyDocumentLinkSetManifest(input);
    // The path repeats one manifest: it does not lead to the checkpoint.
    expect(result.ok ? "" : result.error.code).toBe("stale_predecessor");
  });
  expect(methods).toContain("CheckAccessManifestLocalCheckpoint");
});

test("a snapshot's state is judged before a manifest read in parts", async () => {
  const state = stateAfter(LINKED, BOTH);
  const manifest = await manifestOf(state);
  const expectedManifestHash = await manifestHashOf(state);
  const held = { state, manifest, expectedManifestHash } as SnapshotInput;
  const methods = await methodsCalledBy(async () => {
    expect((await verifyDocumentLinkSetSnapshot(held)).ok).toBe(true);
  });
  expect(methods).toEqual(["VerifyDocumentLinkSetSnapshot"]);

  // A manifest too long to cross whole, whose own fields are refused before
  // the core is asked about the snapshot.
  const crowded = {
    ...manifest,
    epoch: 0,
    referencedPrincipalHeads: Array.from({ length: 4000 }, (_, index) =>
      groupHead(`group-${String(index).padStart(8, "0")}`),
    ),
  };
  const badManifest = await verifyDocumentLinkSetSnapshot({
    ...held,
    manifest: crowded,
  } as SnapshotInput);
  expect(badManifest.ok ? "" : badManifest.error.message).toBe(
    "access manifest.epoch must be a positive integer",
  );
  const badState = await verifyDocumentLinkSetSnapshot({
    ...held,
    state: { ...state, epoch: 0 },
    manifest: crowded,
  } as SnapshotInput);
  expect(badState.ok ? "" : badState.error.message).toBe(
    "document link-set manifest state.epoch must be a positive integer",
  );
});
