import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { isDocumentCreateResponse } from "@tearleads/validators/response";
import {
  accessManifestFromResponse,
  kekStateFromResponse,
} from "../../test/helpers/containers/containerMutationRoutes";
import { buildRootContainerRekeyMutation } from "../../test/helpers/containers/containerRekey";
import { postContainerUserGrant } from "../../test/helpers/containers/mutationFixtures";
import { createChildContainer } from "../../test/helpers/keyingWriterProjectionChild";
import { registeredRoot } from "../../test/helpers/keyingWriterProjectionKit";
import { registeredUser } from "../../test/helpers/registerUser";
import {
  expectCurrentContainerKeyEpochId,
  postCreateDocument,
  prepareDocumentCreateWithInlineRootRekeys,
} from "../../test/helpers/routes/writerProjectionFixtures";
import { getCurrentContainerKeyEpochPins } from "../access/read/containerKekStore";

async function postDocumentCreateWithInlineRootRekeys(
  input: Parameters<typeof prepareDocumentCreateWithInlineRootRekeys>[0],
) {
  const request = await prepareDocumentCreateWithInlineRootRekeys(input);
  return postCreateDocument(input.owner, request);
}

test("document create applies a chained container rekey batch", async () => {
  const { owner, root } = await registeredRoot();
  const firstRekey = await buildRootContainerRekeyMutation({
    previous: root,
    signer: owner,
  });
  const secondRekey = await buildRootContainerRekeyMutation({
    previous: firstRekey.container,
    signer: owner,
  });
  const response = await postDocumentCreateWithInlineRootRekeys({
    owner,
    rekeys: [firstRekey, secondRekey],
    root,
  });

  expect(response.status).toBe(200);
  expect(isDocumentCreateResponse(await response.json())).toBe(true);
  await expectCurrentContainerKeyEpochId(
    root.kekState.containerId,
    secondRekey.kekState.containerKeyEpochId,
  );
  // The batched reader picks each container's latest epoch, not every epoch:
  // this root now has three, and an unknown container simply has no entry.
  const unknownId = crypto.randomUUID();
  const pins = await getCurrentContainerKeyEpochPins(
    [root.kekState.containerId, root.kekState.containerId, unknownId],
    db,
  );
  expect([...pins.keys()]).toEqual([root.kekState.containerId]);
  expect(pins.get(root.kekState.containerId)).toEqual({
    id: secondRekey.kekState.containerKeyEpochId,
    parentContainerKeyEpochId: null,
  });
});

// #2340 finding 1. An inline rekey is a rotation like any other: one that would
// leave a level above a directly granted container pinned to a retired epoch is
// refused, and takes the write down with it. The SDK never signs such a batch
// on its own, but a client is free to rekey a current container inline.

test("an inline rekey that strands a granted path refuses the whole write", async () => {
  const { owner, root } = await registeredRoot();
  const grantee = await registeredUser();
  const upper = await createChildContainer({ parent: root, signer: owner });
  const upperBundle = accessManifestFromResponse(upper);
  const upperKek = kekStateFromResponse(upper);
  const lower = await createChildContainer({
    parent: { bundle: upperBundle, kekState: upperKek },
    parentPath: [root.bundle],
    signer: owner,
  });
  const granted = await postContainerUserGrant({
    ancestors: [root.bundle, upperBundle],
    head: lower,
    parentKekState: upperKek,
    recipient: grantee,
    signer: owner,
  });
  expect(granted.status, (await granted.clone().text()).slice(0, 300)).toBe(
    200,
  );

  // Rotating the root inline strands `upper`, which sits above the grant.
  const rekey = await buildRootContainerRekeyMutation({
    previous: root,
    signer: owner,
  });
  const response = await postDocumentCreateWithInlineRootRekeys({
    owner,
    rekeys: [rekey],
    root,
  });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    code: "document_sync_descendant_rekeys_required",
  });
  // The rekey rolled back with the write it rode in on.
  await expectCurrentContainerKeyEpochId(
    root.kekState.containerId,
    root.kekState.containerKeyEpochId,
  );
});
