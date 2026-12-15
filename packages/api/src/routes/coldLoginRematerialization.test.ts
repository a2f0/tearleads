import { expect, test } from "bun:test";
import { wrapDekForRecipients } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import {
  isDocumentEditAttributionResponse,
  isDocumentSyncResponse,
  isDocumentWriterProjectionResponse,
  isPrincipalPolicyBundleResponse,
} from "@tearleads/validators/response";
import invariant from "invariant";
import { listContainerDocumentPage } from "../../test/helpers/containerDocumentLaneQuery";
import {
  readContainerParentLanePage,
  requestContainerParentLanes,
} from "../../test/helpers/containerParentLaneQuery";
import {
  bootstrapRoot,
  buildRootGrantRequest,
} from "../../test/helpers/keyingWriterProjectionKit";
import {
  createPureApiDocument,
  syncPureApiDocument,
} from "../../test/helpers/pureApiDocumentOps";
import {
  type DecryptableStoredRootFixture,
  recoverRegisteredRootKek,
} from "../../test/helpers/registeredRootKek";
import { registerAndAuthenticate } from "../../test/helpers/registerUser";
import { grantRootThroughRotatedReadGroup } from "../../test/helpers/rotatedReadGroupGrant";
import {
  decodeServedDocumentProjection,
  queryDocumentWriterProjectionRequest,
} from "../../test/helpers/servedWriterProjection";
import { routeApp } from "../routeApp";

type GrantKind = "direct user" | "rotated group";

async function postJson(path: string, token: string, body: unknown) {
  return routeApp.request(path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function grantColdReader(input: {
  grantKind: GrantKind;
  owner: TestUser;
  reader: TestUser;
  root: DecryptableStoredRootFixture;
}): Promise<string | null> {
  if (input.grantKind === "rotated group") {
    const granted = await grantRootThroughRotatedReadGroup({
      actor: input.owner,
      reader: input.reader,
      root: input.root,
    });
    return granted.groupId;
  }

  const grantRequest = await buildRootGrantRequest({
    accessLevel: "read",
    previous: input.root.bundle,
    previousKekState: input.root.kekState,
    recipient: input.reader,
    signer: input.owner,
  });
  const [wrapped] = await wrapDekForRecipients(input.root.plaintextKek, [
    input.reader.userEncryptionKem.publicKey,
  ]);
  invariant(wrapped, "expected the direct reader root wrap");
  const readerWrap = grantRequest.wraps.find(
    (wrap) => Reflect.get(wrap, "recipientId") === input.reader.userId,
  );
  invariant(readerWrap, "expected the direct reader grant wrap");
  Object.assign(readerWrap, {
    kemCipherText: bytesToBase64(wrapped.kemCipherText),
    recipientKeyFingerprint: wrapped.keyFingerprint,
    wrappedKey: bytesToBase64(wrapped.wrappedKey),
  });
  const response = await postJson(
    `/containers/${input.root.kekState.containerId}/share`,
    input.owner.token,
    grantRequest,
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return null;
}

for (const grantKind of ["direct user", "rotated group"] as const) {
  test(`a cold reader can discover, sync, and attribute a document through a ${grantKind} grant`, async () => {
    const owner = createTestUser();
    const reader = createTestUser();
    await registerAndAuthenticate(owner);
    await registerAndAuthenticate(reader);
    const root = await recoverRegisteredRootKek({
      owner,
      root: await bootstrapRoot(owner),
    });
    const created = await createPureApiDocument({
      containerId: root.kekState.containerId,
      owner,
    });
    const pushed = await syncPureApiDocument({
      documentId: created.documentId,
      writer: owner,
    });
    expect(pushed.status).toBe(200);

    const grantedGroupId = await grantColdReader({
      grantKind,
      owner,
      reader,
      root,
    });

    const rootLaneResponse = await requestContainerParentLanes(reader.token, [
      { laneId: "root", parentId: null },
    ]);
    expect(rootLaneResponse.status).toBe(200);
    const rootLane = await readContainerParentLanePage(
      rootLaneResponse,
      "root",
    );
    const discoveredRoot = rootLane.items.find(
      (container) => container.id === root.kekState.containerId,
    );
    invariant(discoveredRoot, "expected the granted root in cold discovery");
    for (const reference of discoveredRoot.metadataReferencedPrincipals) {
      const policyResponse = await routeApp.request(
        `/principals/${reference.principalType}/${reference.principalId}/policy`,
        { headers: { Authorization: `Bearer ${reader.token}` } },
      );
      expect(policyResponse.status).toBe(200);
      const policy: unknown = await policyResponse.json();
      invariant(
        isPrincipalPolicyBundleResponse(policy),
        "expected a referenced principal policy",
      );
      expect(policy.currentState).toEqual(
        expect.objectContaining({
          keyEpoch: reference.keyEpoch,
          principalId: reference.principalId,
          stateHash: reference.stateHash,
          version: reference.version,
        }),
      );
      if (
        grantKind === "rotated group" &&
        reference.principalType === "group" &&
        reference.principalId === grantedGroupId
      ) {
        expect(
          policy.currentMemberEnvelopes.envelopes.map(
            (envelope) => envelope.userId,
          ),
        ).toContain(reader.userId);
      }
    }
    if (grantKind === "rotated group") {
      expect(
        discoveredRoot.metadataReferencedPrincipals.some(
          (reference) =>
            reference.principalType === "group" &&
            reference.principalId === grantedGroupId &&
            reference.keyEpoch > 1,
        ),
      ).toBe(true);
    }

    const listedDocuments = await listContainerDocumentPage(reader.token, {
      containerId: root.kekState.containerId,
    });
    expect(listedDocuments.items.map((document) => document.id)).toContain(
      created.documentId,
    );

    const projectionResponse = await queryDocumentWriterProjectionRequest(
      created.documentId,
      reader.token,
    );
    expect(projectionResponse.status).toBe(200);
    const projection = decodeServedDocumentProjection(
      await projectionResponse.json(),
    );
    invariant(
      isDocumentWriterProjectionResponse(projection),
      "expected a document reader projection",
    );
    const rootProjection = projection.authorizingContainerPaths.find(
      (path) => path.containerId === root.kekState.containerId,
    );
    invariant(rootProjection, "expected the granted root projection");
    const currentRootKek = rootProjection.containerKeks.find(
      (kek) => kek.containerId === root.kekState.containerId,
    );
    invariant(currentRootKek, "expected the granted root KEK");
    if (grantKind === "rotated group") {
      expect(currentRootKek.containerKeyEpoch).toBeGreaterThan(
        root.kekState.containerKeyEpoch,
      );
      expect(currentRootKek.keyring).not.toBeNull();
    }

    const syncResponse = await postJson(
      `/documents/${created.documentId}/sync`,
      reader.token,
      {
        contentKeyEpoch: projection.contentKeyBundle.contentKeyEpoch,
        expectedLinkSetManifestHash: projection.documentManifest.manifestHash,
        expectedTargetHash: projection.contentKeyBundle.targetHash,
        localVersionVector: null,
        outgoingUpdates: [],
        supportsPullPagination: true,
      },
    );
    expect(syncResponse.status, await syncResponse.clone().text()).toBe(200);
    const synced: unknown = await syncResponse.json();
    invariant(
      isDocumentSyncResponse(synced),
      "expected a cold reader document sync response",
    );
    expect(synced.updates.map((update) => update.id)).toContain(
      pushed.updateId,
    );

    const attributionResponse = await routeApp.request(
      `/documents/${created.documentId}/attribution`,
      { headers: { Authorization: `Bearer ${reader.token}` } },
    );
    expect(attributionResponse.status).toBe(200);
    const attribution: unknown = await attributionResponse.json();
    invariant(
      isDocumentEditAttributionResponse(attribution),
      "expected document attribution",
    );
    expect(attribution.segments).toEqual([
      expect.objectContaining({
        authorityKind: "direct",
        writerKeyFingerprint: owner.fingerprint,
        writerUserId: owner.userId,
      }),
    ]);
  }, 20_000);
}
