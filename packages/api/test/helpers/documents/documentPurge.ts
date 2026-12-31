import type {
  DocumentAccessEventBody,
  DocumentPurgeAccessEventBody,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  DocumentPurgeRequest,
} from "@tearleads/validators/request";
import { routeApp } from "../../../src/routeApp";
import {
  asVerifiedContainerManifest,
  createSignedAccessEvent,
  type StoredRootFixture,
} from "../keyingWriterProjectionKit";

export async function buildDocumentPurgeRequest(input: {
  readonly authorizingContainerPath?:
    | readonly AccessManifestBundleWire[]
    | undefined;
  readonly documentId: string;
  readonly documentManifestHash: string;
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
}): Promise<DocumentPurgeRequest> {
  const authorizingContainerPath = input.authorizingContainerPath ?? [
    input.root.bundle,
  ];
  const containerId = input.root.kekState.containerId;
  const containerManifestHash = input.root.bundle.manifestHash;
  const authorizingContainerManifestHashes = authorizingContainerPath.map(
    (bundle) => bundle.manifestHash,
  );
  const body: DocumentPurgeAccessEventBody = {
    authorizingContainerManifestHashes,
    containerId,
    containerManifestHash,
    documentManifestHash: input.documentManifestHash,
    eventType: "document.purge",
  };
  const event = await createSignedAccessEvent({
    body: body as unknown as DocumentAccessEventBody,
    dependencyManifestHashes: authorizingContainerManifestHashes,
    objectId: input.documentId,
    objectKind: "document",
    organizationId: asVerifiedContainerManifest(input.root.bundle).state
      .organizationId,
    previousManifestHash: input.documentManifestHash,
    signer: input.owner,
  });

  return {
    authorizingContainerPathRefs: authorizingContainerPath.map((bundle) => ({
      containerId: asVerifiedContainerManifest(bundle).state.containerId,
      manifestHash: bundle.manifestHash,
    })),
    body: body as unknown as Record<string, unknown>,
    event: event.event as unknown as Record<string, unknown>,
  };
}

/**
 * Posts a purge the owner signed. `app` swaps in another route app (a failing
 * runtime) and `token` authenticates as someone else (an outsider).
 */
export async function postDocumentPurge(input: {
  readonly app?: Pick<typeof routeApp, "request">;
  readonly authorizingContainerPath?:
    | readonly AccessManifestBundleWire[]
    | undefined;
  readonly documentId: string;
  readonly documentManifestHash: string;
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
  readonly token?: string;
}): Promise<Response> {
  const request = await buildDocumentPurgeRequest(input);
  return (input.app ?? routeApp).request(
    `/documents/${input.documentId}/purge`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.token ?? input.owner.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(request),
    },
  );
}

/** Reads a purged document's proof as `token`, bounded at `checkpoint` if given. */
export async function requestDocumentPurgeProof(
  documentId: string,
  token: string,
  checkpoint?: string,
): Promise<Response> {
  const query =
    checkpoint === undefined
      ? ""
      : `?${new URLSearchParams({ documentCheckpointManifestHash: checkpoint })}`;
  return routeApp.request(`/documents/${documentId}/purge${query}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
}
