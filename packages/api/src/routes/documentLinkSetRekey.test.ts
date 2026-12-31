import { expect, test } from "bun:test";
import {
  type AccessEvent,
  type ContainerAccessManifestState,
  computeAccessEventHash,
  deriveContainerAccessManifest,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type { ContainerMutationRequest } from "@tearleads/validators/request";
import {
  type DocumentLinkSetMutationResponse,
  isDocumentLinkSetMutationResponse,
} from "@tearleads/validators/response";
import { buildRekeyRequest } from "../../test/helpers/containers/containerMutationRotations";
import { postJson } from "../../test/helpers/containers/containerMutationRoutes";
import type { StoredContainerMutation } from "../../test/helpers/containers/storedContainerMutation";
import { withDocumentMutationArtifacts } from "../../test/helpers/documents/documentAcknowledgementFixture";
import {
  buildDocumentLinkRequest,
  buildDocumentUnlinkRequest,
  rootDocumentWithChild,
} from "../../test/helpers/documents/documentLinkMutation";
import {
  accessManifestFromContainerResponse,
  asVerifiedContainerManifest,
  kekStateFromContainerResponse,
  type StoredRootFixture,
} from "../../test/helpers/keyingWriterProjectionKit";
import { expectCurrentContainerKeyEpochId } from "../../test/helpers/routes/writerProjectionFixtures";

async function rekeyedChildFixture(
  previous: StoredContainerMutation,
  request: ContainerMutationRequest,
): Promise<StoredContainerMutation> {
  const previousBundle = previous.accessManifest;
  const previousState = asVerifiedContainerManifest(previousBundle).state;
  const body = request.body as {
    containerKeyEpochId: string;
    containerKeyPublicKey: string;
    referencedPrincipalHeads: ContainerAccessManifestState["referencedPrincipalHeads"];
  };
  const eventHash = await computeAccessEventHash(
    request.event as unknown as AccessEvent,
  );
  const state: ContainerAccessManifestState = {
    ...previousState,
    containerKeyEpochId: body.containerKeyEpochId,
    containerKeyPublicKey: body.containerKeyPublicKey,
    epoch: previousState.epoch + 1,
    eventHash,
    previousManifestHash: previousBundle.manifestHash,
    referencedPrincipalHeads: body.referencedPrincipalHeads,
  };
  const previousKek = previous.containerKek;
  return {
    ...previous,
    accessManifest: {
      event: {
        body: request.body,
        event: request.event,
        eventHash,
      },
      // The request carries the hash; the manifest is derived from the state.
      manifest: { ...(await deriveContainerAccessManifest(state)) },
      manifestHash: request.expectedManifestHash,
      state: state as unknown as Record<string, unknown>,
    } as unknown as StoredContainerMutation["accessManifest"],
    containerKek: {
      ...previousKek,
      accessManifestHash: request.expectedManifestHash,
      containerKeyEpoch: previousKek.containerKeyEpoch + 1,
      containerKeyEpochId: body.containerKeyEpochId,
      containerKeyPublicKey: body.containerKeyPublicKey,
    } as unknown as StoredContainerMutation["containerKek"],
  };
}

async function prepareChildInlineRekey(
  owner: TestUser,
  root: StoredRootFixture,
  currentChild: StoredContainerMutation,
) {
  const previous = await accessManifestFromContainerResponse(currentChild);
  const rekeyRequest = await buildRekeyRequest({
    parentKekState: root.kekState,
    previous,
    previousContainerPath: [root.bundle, previous],
    previousKekState: await kekStateFromContainerResponse(currentChild),
    signer: owner,
  });
  const nextChild = await rekeyedChildFixture(currentChild, rekeyRequest);
  return { nextChild, rekeyRequest };
}

async function commitLinkSetMutation(input: {
  readonly action: "link" | "unlink";
  readonly documentId: string;
  readonly owner: TestUser;
  readonly request: unknown;
}): Promise<DocumentLinkSetMutationResponse> {
  const response = await postJson({
    path: `/documents/${input.documentId}/${input.action}`,
    request: input.request,
    token: input.owner.token,
  });
  const body = await response.json();
  expect({ body, status: response.status }).toMatchObject({ status: 200 });
  expect(isDocumentLinkSetMutationResponse(body)).toBe(true);
  return body as DocumentLinkSetMutationResponse;
}

test("document link-set mutations can rekey their changed child container", async () => {
  const {
    child,
    createdDocument: created,
    owner,
    root,
  } = await rootDocumentWithChild();
  const { nextChild: linkChild, rekeyRequest: linkRekeyRequest } =
    await prepareChildInlineRekey(owner, root, child);
  const linkRequest = await buildDocumentLinkRequest({
    child: linkChild,
    createdDocument: created,
    owner,
    root,
  });
  linkRequest.containerRekeys = [linkRekeyRequest];
  const linked = await commitLinkSetMutation({
    action: "link",
    documentId: created.id,
    owner,
    request: linkRequest,
  });

  const { nextChild: unlinkChild, rekeyRequest: unlinkRekeyRequest } =
    await prepareChildInlineRekey(owner, root, linkChild);
  const unlinkRequest = await buildDocumentUnlinkRequest({
    child: unlinkChild,
    linkedDocument: withDocumentMutationArtifacts(linkRequest, linked),
    owner,
    root,
  });
  unlinkRequest.containerRekeys = [unlinkRekeyRequest];
  await commitLinkSetMutation({
    action: "unlink",
    documentId: created.id,
    owner,
    request: unlinkRequest,
  });

  await expectCurrentContainerKeyEpochId(
    child.containerId,
    (await kekStateFromContainerResponse(unlinkChild)).containerKeyEpochId,
  );
});
