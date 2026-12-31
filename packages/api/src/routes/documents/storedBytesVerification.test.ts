import { expect, test } from "bun:test";
import { ApiClient } from "@tearleads/api-client";
import type {
  AccessEvent,
  ContainerAccessManifestState,
  ContainerKeyEpoch,
  ContainerKeyWrap,
  DocumentLinkSetManifestState,
  KeyingCanonicalJson,
  VerifiedContainerKekState,
} from "@tearleads/crypto";
import {
  computeAccessManifestHash,
  computeDocumentContentKeyTargetHash,
  deriveContainerAccessManifest,
  deriveDocumentLinkSetManifest,
  verifyContainerKekState,
  verifySignedAccessEvent,
} from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import type { AccessManifestBundleWire } from "@tearleads/validators/request";
import {
  buildBindFromProjection,
  stageRouteBlob,
} from "../../../test/helpers/blobs/pureApiBlobOps";
import {
  asVerifiedContainerManifest,
  loadPrincipalPoliciesForContainerPaths,
} from "../../../test/helpers/containers/containerMutationRotations";
import {
  createPureApiChild,
  rekeyPureApiContainer,
} from "../../../test/helpers/containers/pureApiContainerOps";
import {
  createPureApiDocument,
  fetchDocumentProjection,
  linkPureApiDocument,
  syncPureApiDocument,
} from "../../../test/helpers/documents/pureApiDocumentOps";
import { bootstrapRoot } from "../../../test/helpers/keyingWriterProjectionKit";
import { registerAndAuthenticateUsers } from "../../../test/helpers/principalPolicyReadFixtures";
import { routeApp } from "../../routeApp";
import { sha256Hex } from "../../utils/sha256";

const SLOT_ID = "stored-bytes";

/**
 * Hash acknowledgements let the writing client keep its own signed plan, so
 * only another device ever reads the stored bytes back. This commits a
 * container create and rekey, a document create, a link set, a sync update,
 * and an attachment bind through the real routes, then has a cold client read
 * every projection back and cryptographically verify every stored manifest,
 * signature, KEK state, and blob byte digest.
 */
test("a cold device verifies every hash-acknowledged write from its stored bytes", async () => {
  const owner = createTestUser();
  await registerAndAuthenticateUsers(owner);
  const root = await bootstrapRoot(owner);
  const organizationId = asVerifiedContainerManifest(root.bundle).state
    .organizationId;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => routeApp.fetch(request),
  });
  const client = new ApiClient(server.url.origin);
  client.setAuthToken(owner.token);

  try {
    // 1. Container mutations: child create + rekey.
    const childId = await createPureApiChild(owner, root.kekState.containerId);
    const rekeyed = await rekeyPureApiContainer(owner, childId);
    if (!rekeyed) throw new Error("Expected child rekey");

    // 2. Document create + initial update + link to the rekeyed child.
    const created = await createPureApiDocument({
      containerId: root.kekState.containerId,
      owner,
    });
    const initialSync = await syncPureApiDocument({
      documentId: created.documentId,
      writer: owner,
    });
    expect(initialSync.status).toBe(200);
    await linkPureApiDocument({
      documentId: created.documentId,
      owner,
      targetContainerId: childId,
    });

    // 3. Attachment stage + bind.
    const staged = await stageRouteBlob({
      apiClient: client,
      organizationId,
    });
    const preBindProj = await fetchDocumentProjection(
      owner,
      created.documentId,
    );
    const { request: bindReq } = await buildBindFromProjection({
      blobId: staged.blobId,
      owner,
      projection: preBindProj,
      slotId: SLOT_ID,
      stagedBlob: staged,
    });
    const bound = await client.bindBlobAttachment(staged.blobId, bindReq);
    if (!bound) throw new Error("Expected bound attachment");

    // 4. Cold client reads every projection and cryptographically verifies it.
    const fresh = new ApiClient(server.url.origin);
    fresh.setAuthToken(owner.token);

    const servedChild = await fresh.getContainerWriterProjection(childId);
    if (!servedChild) throw new Error("Expected served child projection");
    const childPath =
      servedChild.path as unknown as readonly AccessManifestBundleWire[];
    expect(childPath).toHaveLength(2);
    const principalPolicies = await loadPrincipalPoliciesForContainerPaths([
      childPath,
    ]);
    let parentKek: VerifiedContainerKekState | null = null;
    for (let index = 0; index < childPath.length; index += 1) {
      const entry = childPath[index];
      const kekWire = servedChild.containerKeks[index];
      if (!entry || !kekWire) throw new Error("Incomplete child path entry");
      const verified = asVerifiedContainerManifest(entry);
      const signed = await verifySignedAccessEvent({
        body: verified.event.body as unknown as KeyingCanonicalJson,
        event: verified.event.event as unknown as AccessEvent,
        signerPublicKey: owner.signing.signingPublicKey,
      });
      expect(signed.ok).toBe(true);
      const derived = await deriveContainerAccessManifest(
        verified.state as unknown as ContainerAccessManifestState,
      );
      expect(await computeAccessManifestHash(derived)).toBe(entry.manifestHash);
      const verifiedKek = await verifyContainerKekState({
        containerManifest: verified,
        keyEpoch: kekWire.keyEpoch as unknown as ContainerKeyEpoch,
        ...(parentKek ? { parentKekState: parentKek } : {}),
        ...(index > 0 && childPath[index - 1]
          ? {
              parentManifestHistory: [
                asVerifiedContainerManifest(
                  childPath[index - 1] as AccessManifestBundleWire,
                ),
              ],
            }
          : {}),
        principalPolicies,
        wraps: kekWire.wraps as unknown as ContainerKeyWrap[],
      });
      expect(verifiedKek.ok).toBe(true);
      if (!verifiedKek.ok) throw verifiedKek.error;
      parentKek = verifiedKek.value;
    }

    const servedDocument = await fresh.getDocumentWriterProjection(
      created.documentId,
    );
    if (!servedDocument) throw new Error("Expected served document projection");
    expect(servedDocument.documentManifestHistory).toHaveLength(1);
    expect(servedDocument.authorizingContainerPaths).toHaveLength(2);
    for (const bundle of [
      servedDocument.documentManifest,
      ...servedDocument.documentManifestHistory,
    ]) {
      const signed = await verifySignedAccessEvent({
        body: bundle.event.body as unknown as KeyingCanonicalJson,
        event: bundle.event.event as unknown as AccessEvent,
        signerPublicKey: owner.signing.signingPublicKey,
      });
      expect(signed.ok).toBe(true);
      const derived = await deriveDocumentLinkSetManifest(
        bundle.state as unknown as DocumentLinkSetManifestState,
      );
      expect(await computeAccessManifestHash(derived)).toBe(
        bundle.manifestHash,
      );
    }
    expect(
      await computeDocumentContentKeyTargetHash(
        servedDocument.contentKeyBundle.targets.map((target) => ({
          containerId: target.containerId,
          containerKeyEpoch: target.containerKeyEpoch,
          containerKeyEpochId: target.containerKeyEpochId,
          containerManifestHash: target.containerManifestHash,
        })),
      ),
    ).toBe(servedDocument.contentKeyBundle.targetHash);

    const bindings = await fresh.listDocumentAttachments(created.documentId);
    const binding = bindings?.attachments.find(
      (entry) => entry.slotId === SLOT_ID,
    );
    if (!binding) throw new Error("Expected served attachment binding");
    expect(binding.blobId).toBe(staged.blobId);
    const encrypted = await fresh.getBlobBytes(staged.blobId);
    if (!encrypted) throw new Error("Expected stored encrypted blob bytes");
    const downloadedBytes = new Uint8Array(
      await new Response(encrypted.encryptedBytes).arrayBuffer(),
    );
    expect(sha256Hex(downloadedBytes)).toBe(staged.sha256);
  } finally {
    await server.stop(true);
  }
}, 120_000);
