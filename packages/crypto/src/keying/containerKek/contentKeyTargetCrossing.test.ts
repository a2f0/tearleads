import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { defaultCoreTransport } from "@tearleads/core/wasm";
import { hash } from "../containerAccess/containerAccessVectors.testFixtures";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import { computeBlobAccessManifestHash } from "./blobAccessManifest";
import {
  computeBlobContentKeyTargetHash,
  deriveBlobKekTargets,
} from "./blobKeyTargets";
import { blobScene } from "./containerKekBlobTargetVectors.testFixtures";
import {
  containerOf,
  documentScene,
  kekOf,
} from "./containerKekTargetVectors.testFixtures";
import type { Scene } from "./containerKekVectors.testFixtures";
import type {
  DeriveBlobKekTargetsInput,
  DeriveDocumentKekTargetsInput,
} from "./contentKeyTargetTypes";
import {
  computeDocumentContentKeyTargetHash,
  deriveDocumentKekTargets,
} from "./documentKeyTargets";

/*
 * What the vectors cannot hold of the content-key target derivations: how
 * many calls one makes, what it returns of what it was handed, how much
 * evidence it carries, and what it makes of values no caller's types allow.
 */

afterEach(() => {
  mock.restore();
});

const deriveDocument = (scene: Scene) =>
  deriveDocumentKekTargets(scene as unknown as DeriveDocumentKekTargetsInput);
const deriveBlob = (scene: Scene) =>
  deriveBlobKekTargets(scene as unknown as DeriveBlobKekTargetsInput);

/** How many requests a run sends to the core. */
async function requestsOf(run: () => Promise<unknown>): Promise<number> {
  const spy = spyOn(defaultCoreTransport, "dispatch");
  await run();
  const calls = spy.mock.calls.length;
  mock.restore();
  return calls;
}

test("a derivation is one call, and returns the ids it was handed", async () => {
  expect(
    await requestsOf(async () => {
      const derived = await deriveDocument(documentScene);
      if (!derived.ok) throw derived.error;
      expect(derived.value.documentId).toBe("document-1");
      expect(derived.value.linkSetManifestHash).toBe(hash("d1"));
      expect(derived.value.targets.map((target) => target.containerId)).toEqual(
        ["container-a", "container-b"],
      );
      expect(derived.value.linkedContainerManifestHashes).toEqual([
        hash("a1"),
        hash("b1"),
      ]);
      expect(derived.value.documentKeyTargetHash).toBe(
        await computeDocumentContentKeyTargetHash(derived.value.targets),
      );
    }),
    // The derivation, and the hash this test takes of its answer.
  ).toBe(2);
  expect(
    await requestsOf(async () => {
      const derived = await deriveBlob(blobScene);
      if (!derived.ok) throw derived.error;
      expect(derived.value.blobId).toBe("blob-1");
      expect(derived.value.targets).toHaveLength(2);
    }),
  ).toBe(1);
});

test("a blob's derivation answers with the manifest its targets make", async () => {
  const derived = await deriveBlob(blobScene);
  if (!derived.ok) throw derived.error;
  const { blobAccessManifestHash, blobKeyTargetHash, targets, ...manifest } =
    derived.value;
  expect(blobKeyTargetHash).toBe(
    await computeBlobContentKeyTargetHash(targets),
  );
  expect(blobAccessManifestHash).toBe(
    await computeBlobAccessManifestHash({
      version: 1,
      blobId: manifest.blobId,
      organizationId: manifest.organizationId,
      activeBindingIds: [...manifest.activeBindingIds],
      documentManifestHashes: [...manifest.documentManifestHashes],
      linkedContainerManifestHashes: [
        ...manifest.linkedContainerManifestHashes,
      ],
      linkedContainerKeyEpochIds: [...manifest.linkedContainerKeyEpochIds],
      blobKeyTargetHash,
    }),
  );
});

test("values no verified value holds are refused, never read as nothing", async () => {
  const documents: Scene[] = [
    { ...documentScene, documentManifest: undefined },
    { ...documentScene, documentManifest: { manifestHash: hash("d1") } },
    { ...documentScene, linkedContainerManifests: undefined },
    { ...documentScene, linkedContainerManifests: null },
    { ...documentScene, linkedContainerManifests: new Set() },
    { ...documentScene, containerKekStates: "container-a" },
    { ...documentScene, containerKekStates: { length: 0 } },
    { ...documentScene, linkedContainerManifests: [undefined] },
    {
      ...documentScene,
      documentManifest: { state: { linkedContainerIds: "container-a" } },
    },
  ];
  // Each is refused; which refusal depends on where the value is missed.
  for (const scene of documents) {
    expect((await deriveDocument(scene)).ok).toBe(false);
  }
  const blobs: Scene[] = [
    { ...blobScene, activeBindings: undefined },
    { ...blobScene, activeBindings: [undefined] },
    { ...blobScene, activeBindings: [{}] },
    { ...blobScene, documentManifests: undefined },
    { ...blobScene, containerKekStates: undefined },
  ];
  for (const scene of blobs) {
    expect((await deriveBlob(scene)).ok).toBe(false);
  }
  expectVerificationError(
    await deriveDocumentKekTargets(
      undefined as unknown as DeriveDocumentKekTargetsInput,
    ),
    "invalid_shape",
  );
});

test("evidence longer than a request carries is refused as too long", async () => {
  const containers = Array.from({ length: 4000 }, (_, index) =>
    containerOf(`container-${index}`, "a1"),
  );
  const result = await deriveDocument({
    ...documentScene,
    linkedContainerManifests: containers,
    containerKekStates: containers.map((container) => kekOf(container)),
  });
  expectVerificationError(result, "invalid_shape");
  expect(result.ok ? "" : result.error.message).toBe(
    "document KEK target derivation is larger than a keying request carries",
  );
});

test("an answer that is not what the core says it answers with is a fault", async () => {
  const { dispatch } = defaultCoreTransport;
  const answering = (rewrite: (answer: string) => string) =>
    spyOn(defaultCoreTransport, "dispatch").mockImplementation((request) => {
      const response = dispatch.call(defaultCoreTransport, request);
      // One byte a character, so that a rewrite keeps every other byte.
      const text = Buffer.from(response).toString("latin1");
      const rewritten = rewrite(text);
      if (rewritten.length !== text.length || rewritten === text) {
        throw new Error("a rewritten answer must differ and keep its length");
      }
      return new Uint8Array(Buffer.from(rewritten, "latin1"));
    });
  const NO_TEXT = "@tearleads/core answered with a value that is no text";
  // A target whose container is a number.
  answering((answer) => answer.replace('"container-a"', "1".repeat(13)));
  const noContainer = await deriveDocument(documentScene);
  expect(noContainer.ok ? "" : noContainer.error.message).toBe(NO_TEXT);
  mock.restore();
  // An answer named otherwise holds no targets.
  answering((answer) => answer.replace('"targets"', '"targetz"'));
  const noTargets = await deriveDocument(documentScene);
  expect(noTargets.ok ? "" : noTargets.error.message).toBe(
    "@tearleads/core answered with a value that is no list",
  );
  mock.restore();
  // A hash that is a number.
  answering((answer) =>
    answer.replace(
      /"blobKeyTargetHash":"[0-9a-f]{64}"/,
      `"blobKeyTargetHash":${"1".repeat(66)}`,
    ),
  );
  const noHash = await deriveBlob(blobScene);
  expect(noHash.ok ? "" : noHash.error.message).toBe(NO_TEXT);
});
