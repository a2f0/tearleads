import { afterEach, expect, test } from "bun:test";
import {
  computeDocumentContentKeyKeyringHash,
  type DocumentContentKeyKeyring,
  signDocumentContentKeyBundle,
  type UnsignedDocumentContentKeyBundle,
} from "@tearleads/crypto";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../harness/expectations";
import type { ObservedRequest } from "../harness/transport";
import { World } from "../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

function isDocumentUnlink(documentId: string) {
  return (request: ObservedRequest): boolean =>
    request.method === "POST" &&
    request.path.endsWith(`/documents/${documentId}/unlink`);
}

interface UnlinkRequestBodyShape {
  baselineStageId?: unknown;
  contentKeyBundle?: {
    sealedKeyring?: DocumentContentKeyKeyring | null;
    signedBundle?: Record<string, unknown>;
  };
  rotationBaseline?: unknown;
}

function stripRotationBaseline(body: unknown): UnlinkRequestBodyShape {
  if (typeof body !== "object" || body === null) return {};
  const {
    baselineStageId: _baselineStageId,
    rotationBaseline: _rotationBaseline,
    ...rest
  } = body as UnlinkRequestBodyShape;
  return rest;
}

function flipFirstBase64Byte(encoded: string): string {
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length === 0) throw new Error("Expected non-empty base64 payload");
  bytes[0] = (bytes[0] ?? 0) ^ 0xff;
  return bytes.toString("base64");
}

/**
 * Simulates a compromised authorized writer who strips the rotation baseline
 * and poisons the rotated epoch's `sealedKeyring` ciphertext while still
 * validly signing `signedBundle` with their own ML-DSA-87 device key.
 * Because the API is zero-knowledge and cannot decrypt `sealedKeyring`, it
 * accepts the rotation; honest readers must fall back via `WrapBackstop`.
 */
function stripBaselineAndPoisonKeyring(signingPrivateKey: Uint8Array) {
  return async (body: unknown): Promise<unknown> => {
    const stripped = stripRotationBaseline(body);
    const bundle = stripped.contentKeyBundle;
    if (!bundle?.sealedKeyring || !bundle.signedBundle) {
      return stripped;
    }
    const poisonedKeyring: DocumentContentKeyKeyring = {
      ...bundle.sealedKeyring,
      sealed: flipFirstBase64Byte(bundle.sealedKeyring.sealed),
    };
    const poisonedKeyringHash =
      await computeDocumentContentKeyKeyringHash(poisonedKeyring);
    const { signature: _ignoredSignature, ...unsignedFields } =
      bundle.signedBundle;
    const resignedBundle = signDocumentContentKeyBundle(
      {
        ...(unsignedFields as unknown as UnsignedDocumentContentKeyBundle),
        sealedKeyringHash: poisonedKeyringHash,
      },
      signingPrivateKey,
    );
    return {
      ...stripped,
      contentKeyBundle: {
        ...bundle,
        sealedKeyring: poisonedKeyring,
        signedBundle: {
          ...resignedBundle,
          authorizingManifestHashes: [
            ...resignedBundle.authorizingManifestHashes,
          ],
          openingContainerManifestHashes: [
            ...resignedBundle.openingContainerManifestHashes,
          ],
        },
      },
    };
  };
}

// #3588 Option C1 end-to-end:
// Across multiple baseline-free rotations (epochs 1 -> 2 -> 3), every rotation
// seals `predecessorBridge` + `sealedKeyring` under the new DEK and signs the
// bundle with the writer's ML-DSA-87 key. A brand-new cold Bob device recovers
// all historical DEKs from epoch 3's `sealedKeyring` in O(1) without calling
// `/dek-log` and replays v1 + v2 + v3 with zero rotation baselines.
test("cold device opens O(1) sealed DEK keyring across baseline-free rotations with zero baselines", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  await world.addToOrganization(alice, bob);

  const folderA = await world.createFolder(
    alice,
    world.root(alice),
    "Folder A",
  );
  const folderB = await world.createFolder(
    alice,
    world.root(alice),
    "Folder B",
  );
  const folderC = await world.createFolder(
    alice,
    world.root(alice),
    "Folder C",
  );

  const document = await world.createDocument(alice, folderA, "v1 epoch 1");
  const aliceDevice = alice.devices[0];
  if (!aliceDevice) throw new Error("Expected Alice initial device");
  aliceDevice.transport.rewriteRequests(
    isDocumentUnlink(document.documentId),
    stripRotationBaseline,
  );

  // Epoch 1 -> Epoch 2 (baseline-free unlink of folderB).
  await world.linkDocument(alice, document, folderB);
  await world.unlinkDocument(alice, document, folderB);
  expect(await world.contentKeyEpoch(alice, document)).toBe(2);
  await world.editDocument(alice, document, "v2 epoch 2");

  // Epoch 2 -> Epoch 3 (baseline-free unlink of folderC).
  await world.linkDocument(alice, document, folderC);
  await world.unlinkDocument(alice, document, folderC);
  expect(await world.contentKeyEpoch(alice, document)).toBe(3);
  await world.editDocument(alice, document, "v3 epoch 3");

  // Verify GET /documents/{id}/dek-log serves all 3 signed epochs with bridges.
  const dekLog = await aliceDevice.sdk.documents
    .workflowRuntime()
    .apiClient.getDocumentDekLog(document.documentId);
  if (!dekLog) throw new Error("Expected DEK log response");
  expect(dekLog.epochs.map((epoch) => epoch.contentKeyEpoch)).toEqual([
    1, 2, 3,
  ]);
  expect(dekLog.epochs[0]?.predecessorBridge).toBeNull();
  expect(dekLog.epochs[1]?.predecessorBridge).not.toBeNull();
  expect(dekLog.epochs[2]?.predecessorBridge).not.toBeNull();

  // Share Folder A with Bob and boot a cold device; Bob reads v1 + v2 + v3 in
  // O(1) from epoch 3's sealedKeyring with zero `/dek-log` fallback requests.
  await world.shareWithUser(alice, folderA, bob);
  const coldBob = await world.newDevice(bob);
  await expectAccess(world, document);
  const dekLogCalls = coldBob.transport.history.filter(
    (exchange) =>
      exchange.method === "GET" &&
      exchange.path.endsWith(`/documents/${document.documentId}/dek-log`),
  );
  expect(dekLogCalls).toHaveLength(0);
  expectNoSecurityIncidents(world);
}, 300_000);

// #3588 Option C1 `WrapBackstop` + automatic keyring repair end-to-end:
// Compromised writer Mallory opens epoch 2 baseline-free with a poisoned
// `sealedKeyring` ciphertext under Mallory's valid ML-DSA-87 signature.
// Cold Bob still recovers v1 + v2 via retained wraps / `WrapBackstop`; when
// Alice later revokes Mallory and rotates to epoch 3, Alice's heal fetches
// `/dek-log` (`WrapBackstop`), recovers authentic epochs 1 & 2, and seals a
// repaired `sealedKeyring` so cold Charlie reads v1 + v2 + v3 in O(1).
test("poisoned sealed DEK keyring recovers via WrapBackstop dek-log and self-heals on next honest rotation", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const mallory = await world.register("mallory");
  const bob = await world.register("bob");
  const charlie = await world.register("charlie");
  for (const member of [mallory, bob, charlie]) {
    await world.addToOrganization(alice, member);
  }

  const folderA = await world.createFolder(
    alice,
    world.root(alice),
    "Folder A",
  );
  const folderB = await world.createFolder(
    alice,
    world.root(alice),
    "Folder B",
  );
  const document = await world.createDocument(alice, folderA, "v1 honest");
  await world.linkDocument(alice, document, folderB);
  await world.shareWithUser(alice, folderA, mallory);
  await world.shareWithUser(alice, folderB, mallory);
  await world.shareWithUser(alice, folderA, bob);
  await expectAccess(world, document);

  const malloryDevice = mallory.devices[0];
  const aliceDevice = alice.devices[0];
  if (!malloryDevice || !aliceDevice) {
    throw new Error("Expected initial devices");
  }
  const mallorySigningPrivateKey =
    malloryDevice.sdk.identity.signingKeyPair?.signingPrivateKey;
  if (!mallorySigningPrivateKey) {
    throw new Error("Expected Mallory signing key pair");
  }

  // Compromised Mallory unlinks folderB baseline-free with a poisoned keyring.
  malloryDevice.transport.rewriteRequests(
    isDocumentUnlink(document.documentId),
    stripBaselineAndPoisonKeyring(mallorySigningPrivateKey),
  );
  await world.unlinkDocument(mallory, document, folderB);
  expect(await world.contentKeyEpoch(mallory, document)).toBe(2);
  await world.editDocument(mallory, document, "v2 after poisoned keyring");

  // Cold Bob syncs across Mallory's poisoned epoch-2 keyring via WrapBackstop
  // retained wraps and reads both v1 and v2 cleanly.
  await world.newDevice(bob);
  await expectAccess(world, document);

  // Alice revokes Mallory (making epoch 2 stale) and writes v3 -> epoch 3.
  // Alice's rotation must invoke GET /documents/{id}/dek-log to recover epoch 1
  // past Mallory's poisoned epoch-2 keyring and seal a repaired epoch-3 keyring.
  await world.revoke(alice, folderA, mallory);
  const aliceDekLogCountBefore = aliceDevice.transport.history.filter(
    (exchange) =>
      exchange.method === "GET" &&
      exchange.path.endsWith(`/documents/${document.documentId}/dek-log`),
  ).length;
  await world.editDocument(alice, document, "v3 repaired by honest Alice");
  expect(await world.contentKeyEpoch(alice, document)).toBe(3);

  const aliceDekLogCallsAfter = aliceDevice.transport.history.filter(
    (exchange) =>
      exchange.method === "GET" &&
      exchange.path.endsWith(`/documents/${document.documentId}/dek-log`) &&
      exchange.status === 200,
  );
  expect(aliceDekLogCallsAfter.length).toBeGreaterThan(aliceDekLogCountBefore);

  // Cold Charlie joins Folder A after Alice's repair and opens epochs 1..3 in
  // O(1) from epoch 3's repaired sealedKeyring with zero `/dek-log` calls.
  await world.shareWithUser(alice, folderA, charlie);
  const coldCharlie = await world.newDevice(charlie);
  await expectAccess(world, document);
  const charlieDekLogCalls = coldCharlie.transport.history.filter(
    (exchange) =>
      exchange.method === "GET" &&
      exchange.path.endsWith(`/documents/${document.documentId}/dek-log`),
  );
  expect(charlieDekLogCalls).toHaveLength(0);
  expectNoSecurityIncidents(world);
}, 300_000);
