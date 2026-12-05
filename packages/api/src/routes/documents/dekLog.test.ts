import { expect, test } from "bun:test";
import { createTestUser } from "@tearleads/test-utils";
import {
  DOCUMENT_NOT_FOUND_ERROR_CODE,
  type DocumentDekLogResponse,
  isDocumentDekLogResponse,
} from "@tearleads/validators/response";
import { authenticate } from "../../../test/helpers/authenticate";
import { buildContainerGrantRequest } from "../../../test/helpers/containerGrantMutation";
import { withDocumentMutationArtifacts } from "../../../test/helpers/documentAcknowledgementFixture";
import {
  buildDocumentLinkRequest,
  buildDocumentUnlinkRequest,
} from "../../../test/helpers/documentLinkMutation";
import { createSignedDocumentSyncRequest } from "../../../test/helpers/documentUpdateRequests";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  bootstrapRoot,
  createDocument,
  createDocumentRequest,
  kekStateFromContainerResponse,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registerUser } from "../../../test/helpers/registerUser";
import { withStoredContainerMutation } from "../../../test/helpers/storedContainerMutation";
import { routeApp } from "../../routeApp";

function getDekLog(token: string, documentId: string, query = "") {
  return routeApp.request(
    `/documents/${documentId}/dek-log${query ? `?${query}` : ""}`,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    },
  );
}

function postJson(token: string, path: string, body: unknown) {
  return routeApp.request(path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

test("GET /documents/:documentId/dek-log validates ids, enforces read access, scopes targets, and serves one keyring per request", async () => {
  const owner = createTestUser();
  const childReader = createTestUser();
  const outsider = createTestUser();
  for (const user of [owner, childReader, outsider]) {
    await registerUser(user);
    await authenticate(user);
  }
  const root = await bootstrapRoot(owner);
  const childA = await createChildContainer({ parent: root, signer: owner });
  const childB = await createChildContainer({ parent: root, signer: owner });

  // Invalid UUID -> 400; absent UUID -> coded 404 document_not_found.
  expect((await getDekLog(owner.token, "not-a-uuid")).status).toBe(400);
  const absentRes = await getDekLog(owner.token, crypto.randomUUID());
  expect(absentRes.status).toBe(404);
  expect(await absentRes.json()).toMatchObject({
    code: DOCUMENT_NOT_FOUND_ERROR_CODE,
  });

  // Share childA (read-only) with childReader before linking so childA's head
  // is already current; childReader has NO access to root or childB.
  const childAInitialBundle = await accessManifestFromContainerResponse(childA);
  const childAInitialKek = await kekStateFromContainerResponse(childA);
  const shareAReq = await buildContainerGrantRequest({
    accessLevel: "read",
    parentKekState: root.kekState,
    previous: childAInitialBundle,
    previousContainerPath: [root.bundle, childAInitialBundle],
    previousKekState: childAInitialKek,
    recipient: childReader,
    signer: owner,
  });
  const shareARes = await postJson(
    owner.token,
    `/containers/${childA.containerId}/share`,
    shareAReq,
  );
  expect(shareARes.status).toBe(200);
  const sharedChildA = await withStoredContainerMutation(
    await shareARes.json(),
  );
  const childABundle = await accessManifestFromContainerResponse(sharedChildA);
  const childAKek = await kekStateFromContainerResponse(sharedChildA);

  // Create in root (epoch 1), additively link childA (epoch 1), commit an
  // update, unlink root without a rotation baseline (epoch 2, now only in
  // childA), and additively link childB (epoch 2 -> {childA, childB}).
  const created = await createDocument({ owner, root });
  const linkAReq = await buildDocumentLinkRequest({
    child: sharedChildA,
    createdDocument: created,
    owner,
    root,
  });
  const linkARes = await postJson(
    owner.token,
    `/documents/${created.id}/link`,
    linkAReq,
  );
  expect(linkARes.status).toBe(200);
  const linkedA = withDocumentMutationArtifacts(
    linkAReq,
    await linkARes.json(),
  );

  const epoch1Update = await createSignedDocumentSyncRequest({
    created: linkedA as unknown as typeof created,
    owner,
    root,
  });
  expect(
    (
      await postJson(
        owner.token,
        `/documents/${created.id}/sync`,
        epoch1Update.request,
      )
    ).status,
  ).toBe(200);

  const unlinkRootReq = await buildDocumentUnlinkRequest({
    child: sharedChildA,
    linkedDocument: linkedA,
    owner,
    remainingContainer: {
      bundle: childABundle,
      kekState: childAKek,
      principalPolicies: root.principalPolicies,
    },
    remainingContainerPath: [root.bundle, childABundle],
    root,
    unlinkedContainer: root,
    unlinkedContainerPath: [root.bundle],
  });
  delete unlinkRootReq.rotationBaseline;
  const unlinkRes = await postJson(
    owner.token,
    `/documents/${created.id}/unlink`,
    unlinkRootReq,
  );
  expect(unlinkRes.status).toBe(200);
  const unlinked = withDocumentMutationArtifacts(
    unlinkRootReq,
    await unlinkRes.json(),
  );

  const linkBReq = await buildDocumentLinkRequest({
    authorizingContainerPath: [root.bundle, childABundle],
    child: childB,
    createdDocument: unlinked as unknown as typeof created,
    owner,
    root,
  });
  expect(
    (await postJson(owner.token, `/documents/${created.id}/link`, linkBReq))
      .status,
  ).toBe(200);

  // Outsider is refused with 403.
  expect((await getDekLog(outsider.token, created.id)).status).toBe(403);

  // Without keyringForEpoch, both epochs return signedBundle + bridge, and ZERO keyrings.
  const ownerLogRes = await getDekLog(owner.token, created.id);
  expect(ownerLogRes.status).toBe(200);
  const ownerLog = (await ownerLogRes.json()) as DocumentDekLogResponse;
  expect(isDocumentDekLogResponse(ownerLog)).toBe(true);
  expect(ownerLog.hasMore).toBe(false);
  expect(ownerLog.epochs.map((e) => e.contentKeyEpoch)).toEqual([1, 2]);
  expect(ownerLog.epochs[0]?.predecessorBridge).toBeNull();
  expect(ownerLog.epochs[0]?.sealedKeyring).toBeNull();
  expect(ownerLog.epochs[1]?.predecessorBridge).not.toBeNull();
  expect(ownerLog.epochs[1]?.sealedKeyring).toBeNull();

  // With keyringForEpoch=2, ONLY epoch 2 carries sealedKeyring.
  const keyringRes = await getDekLog(
    owner.token,
    created.id,
    "keyringForEpoch=2",
  );
  expect(keyringRes.status).toBe(200);
  const keyringLog = (await keyringRes.json()) as DocumentDekLogResponse;
  expect(keyringLog.epochs[0]?.sealedKeyring).toBeNull();
  expect(keyringLog.epochs[1]?.sealedKeyring?.contentKeyEpoch).toBe(2);

  // Pagination via afterKeyEpoch=1 returns only epoch 2.
  const pagedRes = await getDekLog(owner.token, created.id, "afterKeyEpoch=1");
  expect(pagedRes.status).toBe(200);
  const pagedLog = (await pagedRes.json()) as DocumentDekLogResponse;
  expect(pagedLog.epochs.map((e) => e.contentKeyEpoch)).toEqual([2]);

  // childReader ONLY sees wraps for childA — NEVER root (unlinked) or childB (inaccessible).
  const readerLogRes = await getDekLog(
    childReader.token,
    created.id,
    "keyringForEpoch=2",
  );
  expect(readerLogRes.status).toBe(200);
  const readerLog = (await readerLogRes.json()) as DocumentDekLogResponse;
  expect(isDocumentDekLogResponse(readerLog)).toBe(true);
  for (const epoch of readerLog.epochs) {
    expect(epoch.targets.map((t) => t.containerId)).toEqual([
      childA.containerId,
    ]);
  }
  expect(readerLog.epochs[1]?.sealedKeyring?.contentKeyEpoch).toBe(2);
});

test("POST /documents rejects unsigned, forged-signature, and mismatched-signer content-key bundles", async () => {
  const owner = createTestUser();
  const other = createTestUser();
  for (const user of [owner, other]) {
    await registerUser(user);
    await authenticate(user);
  }
  const root = await bootstrapRoot(owner);

  // 1. Missing signedBundle -> 400.
  const missingReq = await createDocumentRequest({ owner, root });
  const missingRes = await postJson(owner.token, "/documents", {
    ...missingReq,
    contentKeyBundle: {
      ...missingReq.contentKeyBundle,
      signedBundle: undefined,
    },
  });
  expect(missingRes.status).toBe(400);

  // 2. Tampered signature -> 403 (signature_mismatch).
  const tamperedReq = await createDocumentRequest({ owner, root });
  const tamperedSignedBundle = tamperedReq.contentKeyBundle.signedBundle;
  if (!tamperedSignedBundle) throw new Error("Expected signedBundle");
  const originalSig = tamperedSignedBundle.signature;
  const tamperedRes = await postJson(owner.token, "/documents", {
    ...tamperedReq,
    contentKeyBundle: {
      ...tamperedReq.contentKeyBundle,
      signedBundle: {
        ...tamperedSignedBundle,
        signature: originalSig.startsWith("A")
          ? `B${originalSig.slice(1)}`
          : `A${originalSig.slice(1)}`,
      },
    },
  });
  expect(tamperedRes.status).toBe(403);

  // 3. Signed by another user (not the authenticated actor) -> 400/403.
  const wrongSignerReq = await createDocumentRequest({ owner, root });
  const wrongSignedBundle = wrongSignerReq.contentKeyBundle.signedBundle;
  if (!wrongSignedBundle) throw new Error("Expected signedBundle");
  const wrongSignerRes = await postJson(owner.token, "/documents", {
    ...wrongSignerReq,
    contentKeyBundle: {
      ...wrongSignerReq.contentKeyBundle,
      signedBundle: {
        ...wrongSignedBundle,
        signerUserId: other.userId,
        signerKeyFingerprint: other.fingerprint,
      },
    },
  });
  expect([400, 403]).toContain(wrongSignerRes.status);
});
