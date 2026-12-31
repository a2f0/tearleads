import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import invariant from "invariant";
import { documentWithRoot } from "../../../test/helpers/blobs/attachmentDocumentVersionKit";
import {
  bindAttachmentForSession,
  loadDocumentBindingsAndUpdates,
} from "../../../test/helpers/blobs/bindTestFixtures";
import {
  buildBind,
  stageBlob,
} from "../../../test/helpers/blobs/blobAttachmentKit";
import { buildRootContainerRekeyMutation } from "../../../test/helpers/containers/containerRekey";
import { createSignedDocumentSyncRequest } from "../../../test/helpers/documentUpdateRequests";
import { createDocumentRequest } from "../../../test/helpers/keyingWriterProjectionKit";
import { buildSignedDocumentContentKeyBundleArtifacts } from "../../../test/helpers/signedDocumentContentKeyBundleFixture";
import { getCurrentAccessManifestHead } from "../../access/read/accessManifestStore";

async function rekeyedBindFixture(staleSeed: boolean) {
  const { document, owner, root } = await documentWithRoot();
  const rekey = await buildRootContainerRekeyMutation({
    previous: root,
    signer: owner,
  });
  const nextRoot = {
    bundle: rekey.bundle,
    kekState: rekey.kekState,
    principalPolicies: root.principalPolicies,
  };
  const nextTargets = await createDocumentRequest({
    documentId: document.id,
    owner,
    root: nextRoot,
  });
  const nextContentKeyEpoch = document.contentKeyEpoch + 1;
  const organizationId = String(
    Reflect.get(document.accessManifest.state, "organizationId"),
  );
  const rotatedArtifacts = await buildSignedDocumentContentKeyBundleArtifacts({
    authorizingManifestHashes: [nextRoot.bundle.manifestHash],
    contentKeyEpoch: nextContentKeyEpoch,
    documentId: document.id,
    linkSetManifestHash: document.manifestHash,
    openingContainerManifestHashes: [nextRoot.bundle.manifestHash],
    organizationId,
    signer: owner,
  });
  const { request: sync, updateId } = await createSignedDocumentSyncRequest({
    created: document,
    owner,
    root: staleSeed ? root : nextRoot,
    includeContentKeyBundle: true,
    contentKeyBundle: {
      ...nextTargets.contentKeyBundle,
      ...rotatedArtifacts,
      documentId: document.id,
      contentKeyEpoch: nextContentKeyEpoch,
      linkSetManifestHash: document.manifestHash,
    },
  });
  const [update] = sync.outgoingUpdates;
  invariant(update, "expected a first update");
  const blobId = crypto.randomUUID();
  const { request } = await buildBind({
    blobId,
    document,
    owner,
    root: nextRoot,
    stagedBlob: await stageBlob(owner, blobId),
  });
  return {
    blobId,
    document,
    owner,
    rekey,
    root,
    updateId,
    request: {
      ...request,
      containerRekeys: [rekey.request],
      documentSync: {
        ...sync,
        localVersionVector: update.partialEndVersionVector,
      },
    },
  };
}

test.each([false, true])(
  "carried bind sync uses post-rekey heads (stale seed: %s)",
  async (staleSeed) => {
    const fixture = await rekeyedBindFixture(staleSeed);
    let failure: unknown;
    const response = await bindAttachmentForSession(
      fixture.owner,
      fixture.blobId,
      fixture.request,
      "locked-head-bind-rekey",
    ).catch((error: unknown) => {
      failure = error;
    });
    const rootHead = await getCurrentAccessManifestHead(
      "container",
      fixture.root.kekState.containerId,
      db,
    );
    const { bindingBlobIds, updateIds } = await loadDocumentBindingsAndUpdates(
      fixture.document.id,
    );
    if (staleSeed) {
      expect(failure).toMatchObject({
        status: 409,
        message: "authorizingContainerPathRefs[0][0] is stale",
      });
      expect(response).toBeUndefined();
      expect(rootHead?.manifestHash).toBe(fixture.root.bundle.manifestHash);
      expect(bindingBlobIds).toEqual([]);
      expect(updateIds).toEqual([]);
    } else {
      expect(failure).toBeUndefined();
      expect(response?.documentSync?.acceptedOutgoingUpdateIds).toEqual([
        fixture.updateId,
      ]);
      expect(rootHead?.manifestHash).toBe(fixture.rekey.bundle.manifestHash);
      expect(bindingBlobIds).toEqual([fixture.blobId]);
      expect(updateIds).toEqual([fixture.updateId]);
    }
  },
);
