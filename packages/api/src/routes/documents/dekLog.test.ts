import { expect, test } from "bun:test";
import type { TestUser } from "@tearleads/test-utils";
import type { DocumentCreateRequest } from "@tearleads/validators/request";
import {
  DOCUMENT_NOT_FOUND_ERROR_CODE,
  type DocumentDekLogResponse,
  isDocumentDekLogResponse,
} from "@tearleads/validators/response";
import { buildContainerGrantRequest } from "../../../test/helpers/containers/containerGrantMutation";
import { withStoredContainerMutation } from "../../../test/helpers/containers/storedContainerMutation";
import { withDocumentMutationArtifacts } from "../../../test/helpers/documents/documentAcknowledgementFixture";
import {
  buildDocumentLinkRequest,
  buildDocumentUnlinkRequest,
  commitDocumentLinkSet,
} from "../../../test/helpers/documents/documentLinkMutation";
import {
  getAuthedRoute,
  postContainerRoute,
  postDocumentCreate,
  postDocumentRoute,
} from "../../../test/helpers/documents/routeFixtures";
import { createSignedDocumentSyncRequest } from "../../../test/helpers/documentUpdateRequests";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  createDocument,
  createDocumentRequest,
  kekStateFromContainerResponse,
  registeredRoot,
  type StoredRootFixture,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registeredUser } from "../../../test/helpers/registerUser";

function getDekLog(token: string, documentId: string, query = "") {
  return getAuthedRoute(
    token,
    `/documents/${documentId}/dek-log${query ? `?${query}` : ""}`,
  );
}

async function expectDekLogResponse(
  token: string,
  documentId: string,
  query = "",
): Promise<DocumentDekLogResponse> {
  const response = await getDekLog(token, documentId, query);
  expect(response.status).toBe(200);
  const body = (await response.json()) as DocumentDekLogResponse;
  expect(isDocumentDekLogResponse(body)).toBe(true);
  return body;
}

async function postCreateWithSignedBundle(
  owner: TestUser,
  root: StoredRootFixture,
  override: (
    signedBundle: NonNullable<
      DocumentCreateRequest["contentKeyBundle"]["signedBundle"]
    >,
  ) => DocumentCreateRequest["contentKeyBundle"]["signedBundle"],
): Promise<Response> {
  const request = await createDocumentRequest({ owner, root });
  const signedBundle = request.contentKeyBundle.signedBundle;
  if (!signedBundle) throw new Error("Expected signedBundle");
  return postDocumentCreate(owner.token, {
    ...request,
    contentKeyBundle: {
      ...request.contentKeyBundle,
      signedBundle: override(signedBundle),
    },
  });
}

test("GET /documents/:documentId/dek-log validates ids, enforces read access, scopes targets, and serves one keyring per request", async () => {
  const { owner, root } = await registeredRoot();
  const childReader = await registeredUser();
  const outsider = await registeredUser();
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
  const shareARes = await postContainerRoute(
    owner.token,
    childA.containerId,
    "share",
    shareAReq,
  );
  expect(shareARes.status).toBe(200);
  const sharedChildA = await withStoredContainerMutation(
    await shareARes.json(),
  );
  const childABundle = await accessManifestFromContainerResponse(sharedChildA);
  const childAKek = await kekStateFromContainerResponse(sharedChildA);

  // Create in root (epoch 1), additively link childA (epoch 1), commit an
  // update, unlink root (epoch 2, now only in childA), and additively link
  // childB (epoch 2 -> {childA, childB}).
  const created = await createDocument({ owner, root });
  const linkAReq = await buildDocumentLinkRequest({
    child: sharedChildA,
    createdDocument: created,
    owner,
    root,
  });
  const linkedA = withDocumentMutationArtifacts(
    linkAReq,
    await commitDocumentLinkSet({
      documentId: created.id,
      operation: "link",
      owner,
      request: linkAReq,
    }),
  );

  const epoch1Update = await createSignedDocumentSyncRequest({
    created: linkedA as unknown as typeof created,
    owner,
    root,
  });
  expect(
    (
      await postDocumentRoute(
        owner.token,
        created.id,
        "sync",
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
  const unlinked = withDocumentMutationArtifacts(
    unlinkRootReq,
    await commitDocumentLinkSet({
      documentId: created.id,
      operation: "unlink",
      owner,
      request: unlinkRootReq,
    }),
  );

  const linkBReq = await buildDocumentLinkRequest({
    authorizingContainerPath: [root.bundle, childABundle],
    child: childB,
    createdDocument: unlinked as unknown as typeof created,
    owner,
    root,
  });
  await commitDocumentLinkSet({
    documentId: created.id,
    operation: "link",
    owner,
    request: linkBReq,
  });

  // Outsider is refused with 403.
  expect((await getDekLog(outsider.token, created.id)).status).toBe(403);

  // Without keyringForEpoch, both epochs return signedBundle + bridge, and ZERO keyrings.
  const ownerLog = await expectDekLogResponse(owner.token, created.id);
  expect(ownerLog.hasMore).toBe(false);
  expect(ownerLog.epochs.map((e) => e.contentKeyEpoch)).toEqual([1, 2]);
  expect(ownerLog.epochs[0]?.predecessorBridge).toBeNull();
  expect(ownerLog.epochs[0]?.sealedKeyring).toBeNull();
  expect(ownerLog.epochs[1]?.predecessorBridge).not.toBeNull();
  expect(ownerLog.epochs[1]?.sealedKeyring).toBeNull();

  // With keyringForEpoch=2, ONLY epoch 2 carries sealedKeyring.
  const keyringLog = await expectDekLogResponse(
    owner.token,
    created.id,
    "keyringForEpoch=2",
  );
  expect(keyringLog.epochs[0]?.sealedKeyring).toBeNull();
  expect(keyringLog.epochs[1]?.sealedKeyring?.contentKeyEpoch).toBe(2);

  // Pagination via afterKeyEpoch=1 returns only epoch 2.
  const pagedLog = await expectDekLogResponse(
    owner.token,
    created.id,
    "afterKeyEpoch=1",
  );
  expect(pagedLog.epochs.map((e) => e.contentKeyEpoch)).toEqual([2]);

  // childReader ONLY sees wraps for childA — NEVER root (unlinked) or childB (inaccessible).
  const readerLog = await expectDekLogResponse(
    childReader.token,
    created.id,
    "keyringForEpoch=2",
  );
  for (const epoch of readerLog.epochs) {
    expect(epoch.targets.map((t) => t.containerId)).toEqual([
      childA.containerId,
    ]);
  }
  expect(readerLog.epochs[1]?.sealedKeyring?.contentKeyEpoch).toBe(2);
});

test("POST /documents rejects unsigned, forged-signature, and mismatched-signer content-key bundles", async () => {
  const { owner, root } = await registeredRoot();
  const other = await registeredUser();

  // 1. Missing signedBundle -> 400.
  expect(
    (await postCreateWithSignedBundle(owner, root, () => undefined)).status,
  ).toBe(400);

  // 2. Tampered signature -> 403 (signature_mismatch).
  expect(
    (
      await postCreateWithSignedBundle(owner, root, (signedBundle) => ({
        ...signedBundle,
        signature: signedBundle.signature.startsWith("A")
          ? `B${signedBundle.signature.slice(1)}`
          : `A${signedBundle.signature.slice(1)}`,
      }))
    ).status,
  ).toBe(403);

  // 3. Signed by another user (not the authenticated actor) -> 403 (signer_mismatch).
  expect(
    (
      await postCreateWithSignedBundle(owner, root, (signedBundle) => ({
        ...signedBundle,
        signerKeyFingerprint: other.fingerprint,
        signerUserId: other.userId,
      }))
    ).status,
  ).toBe(403);
});
