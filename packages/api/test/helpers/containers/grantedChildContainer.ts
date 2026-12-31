import { expect } from "bun:test";
import { createTestUser } from "@tearleads/test-utils";
import { createChildContainerFixture } from "../keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  bootstrapRoot,
  kekStateFromContainerResponse,
} from "../keyingWriterProjectionKit";
import { getDefaultOrganizationId } from "../organizations/organizationMembership";
import { registerAndAuthenticateUsers } from "../principalPolicyReadFixtures";
import {
  buildContainerDeleteRequest,
  postContainerDelete,
} from "./containerDelete";
import { grantContainerThroughReadGroup } from "./containerGroupGrant";

/**
 * A folder below its owner's root that a group may read. `remove` deletes it and
 * returns the deletion that the owner signed for `path`.
 */
export async function grantedChild() {
  const owner = createTestUser();
  await registerAndAuthenticateUsers(owner);
  const organizationId = await getDefaultOrganizationId(owner.userId);
  const root = await bootstrapRoot(owner);
  const child = await createChildContainerFixture({
    parent: { bundle: root.bundle, kekState: root.kekState },
    signer: owner,
  });
  const containerId = child.response.containerId;
  const { groupId, response: granted } = await grantContainerThroughReadGroup({
    actor: owner,
    container: {
      bundle: await accessManifestFromContainerResponse(child.response),
      kekState: await kekStateFromContainerResponse(child.response),
      plaintextKek: child.plaintextKek,
    },
    parentKekState: root.kekState,
    parentPath: [root.bundle],
  });
  const path = [
    root.bundle,
    await accessManifestFromContainerResponse(granted),
  ];
  const remove = async () => {
    const request = await buildContainerDeleteRequest({ path, signer: owner });
    const response = await postContainerDelete(containerId, owner, request);
    expect(response.status, await response.clone().text()).toBe(200);
    return request;
  };
  return { owner, organizationId, containerId, groupId, path, remove, root };
}
