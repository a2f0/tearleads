import { expect } from "bun:test";
import { computeDocumentContentKeyTargetHash } from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import { routeApp } from "../../../src/routeApp";
import { expectMutationSuccess } from "../containers/containerMutationRoutes";
import { postJson } from "../containers/postJson";
import type { StoredContainerMutation } from "../containers/storedContainerMutation";
import { contentKeyEnvelopeFixture } from "../contentKeyEnvelope";
import type { CreatedDocumentFixture } from "../documents/documentAcknowledgementFixture";
import {
  accessManifestFromContainerResponse,
  buildRootGrantRequest,
  kekStateFromContainerResponse,
  type StoredRootFixture,
} from "../keyingWriterProjectionKit";
import { buildRootRevokeRequest } from "../keyingWriterProjectionRevoke";
import { registeredUser } from "../registerUser";
import {
  decodeServedDocumentProjectionItem,
  queryDocumentWriterProjectionRequest,
} from "../servedWriterProjection";
import { buildSignedDocumentContentKeyBundleArtifacts } from "../signedDocumentContentKeyBundleFixture";

async function commitRootContainerMutation(input: {
  readonly action: "revoke" | "share";
  readonly owner: TestUser;
  readonly request: unknown;
  readonly root: StoredRootFixture;
}): Promise<StoredContainerMutation> {
  return expectMutationSuccess(
    await postJson({
      path: `/containers/${input.root.kekState.containerId}/${input.action}`,
      request: input.request,
      token: input.owner.token,
    }),
  );
}

/** The owner shares its root with `recipient`; expects the grant to commit. */
export async function shareRoot(input: {
  readonly accessLevel?: "read" | undefined;
  readonly owner: TestUser;
  readonly recipient: TestUser;
  readonly root: StoredRootFixture;
}): Promise<StoredContainerMutation> {
  const request = await buildRootGrantRequest({
    accessLevel: input.accessLevel,
    previous: input.root.bundle,
    previousKekState: input.root.kekState,
    recipient: input.recipient,
    signer: input.owner,
  });
  return commitRootContainerMutation({
    action: "share",
    owner: input.owner,
    request,
    root: input.root,
  });
}

/** The owner revokes `revokedUser`'s share of its root; expects it to commit. */
export async function revokeRoot(input: {
  readonly owner: TestUser;
  readonly revokedUser: TestUser;
  readonly root: StoredRootFixture;
  readonly shared: StoredContainerMutation;
}): Promise<StoredContainerMutation> {
  const request = await buildRootRevokeRequest({
    previous: await accessManifestFromContainerResponse(input.shared),
    previousKekState: await kekStateFromContainerResponse(input.shared),
    revokedUser: input.revokedUser,
    signer: input.owner,
  });
  return commitRootContainerMutation({
    action: "revoke",
    owner: input.owner,
    request,
    root: input.root,
  });
}

/**
 * Shares the root with a throwaway recipient and immediately revokes them,
 * rotating the root container key epoch under every pre-existing document's
 * stored content-key bundle — the state the stale-bundle protocol handles.
 */
export async function shareAndRevokeRoot(input: {
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
}) {
  const recipient = await registeredUser();
  const shared = await shareRoot({ ...input, recipient });
  const revoked = await revokeRoot({
    ...input,
    revokedUser: recipient,
    shared,
  });
  // The revoke rotated the container key epoch; the document's stored bundle
  // still points at the pre-revoke epoch.
  expect(revoked.containerKek.containerKeyEpochId).not.toBe(
    input.root.kekState.containerKeyEpochId,
  );

  return {
    revokedKek: await kekStateFromContainerResponse(revoked),
    revokedManifest: await accessManifestFromContainerResponse(revoked),
  };
}

export async function getWriterProjection(
  owner: TestUser,
  documentId: string,
): Promise<{ response: Response; projection: unknown }> {
  const response = await queryDocumentWriterProjectionRequest(
    documentId,
    owner.token,
  );
  const body: unknown = await response.json();
  if (response.status !== 200) {
    return { response, projection: body };
  }
  const item = decodeServedDocumentProjectionItem(body);
  return {
    response,
    projection: "failure" in item ? item.failure : item.projection,
  };
}

export async function postDocumentSync(
  owner: TestUser,
  documentId: string,
  request: unknown,
): Promise<Response> {
  return routeApp.request(`/documents/${documentId}/sync`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${owner.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(request),
  });
}

/**
 * The bundle a healing writer submits: the (opaque, re-wrapped) content key
 * bound to the post-revoke targets at the next content-key epoch.
 */
export async function buildHealedContentKeyBundle(input: {
  readonly created: CreatedDocumentFixture;
  readonly owner: TestUser;
  readonly revokedKek: Awaited<
    ReturnType<typeof kekStateFromContainerResponse>
  >;
  readonly revokedManifestHash: string;
}): Promise<CreatedDocumentFixture["contentKeyBundle"]> {
  const targets = [
    {
      containerId: input.revokedKek.containerId,
      containerManifestHash: input.revokedManifestHash,
      containerKeyEpochId: input.revokedKek.containerKeyEpochId,
      containerKeyEpoch: input.revokedKek.containerKeyEpoch,
    },
  ];
  const contentKeyEpoch = input.created.contentKeyEpoch + 1;
  const organizationId = String(
    Reflect.get(input.created.accessManifest.state, "organizationId"),
  );
  const bundleArtifacts = await buildSignedDocumentContentKeyBundleArtifacts({
    contentKeyEpoch,
    documentId: input.created.id,
    linkSetManifestHash: input.created.manifestHash,
    openingContainerManifestHashes: [input.revokedManifestHash],
    organizationId,
    signer: input.owner,
  });

  return {
    ...bundleArtifacts,
    contentKeyEpoch,
    documentId: input.created.id,
    linkSetManifestHash: input.created.manifestHash,
    targetHash: await computeDocumentContentKeyTargetHash(targets),
    targets: targets.map((target) => ({
      ...target,
      ...contentKeyEnvelopeFixture(
        "Document",
        `document-key:${input.created.id}:rewrapped`,
      ),
    })),
  };
}
