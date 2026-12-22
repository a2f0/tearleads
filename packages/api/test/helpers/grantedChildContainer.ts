import { expect } from "bun:test";
import { createTestUser } from "@tearleads/test-utils";
import { routeApp } from "../../src/routeApp";
import { grantContainerThroughReadGroup } from "./containerGroupGrant";
import { createChildContainerFixture } from "./keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  bootstrapRoot,
  kekStateFromContainerResponse,
} from "./keyingWriterProjectionKit";
import { getDefaultOrganizationId } from "./organizationMembership";
import { registerAndAuthenticateUsers } from "./principalPolicyReadFixtures";

/**
 * A folder below its owner's root that a group may read. `remove` deletes it by
 * the unsigned route; `path` is what a signed deletion cites.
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
  const remove = async () => {
    const response = await routeApp.request(`/containers/${containerId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${owner.token}` },
    });
    expect(response.status, await response.clone().text()).toBe(200);
  };
  const path = [
    root.bundle,
    await accessManifestFromContainerResponse(granted),
  ];
  return { owner, organizationId, containerId, groupId, path, remove, root };
}
