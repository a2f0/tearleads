import { createTestUser, type TestUser } from "@tearleads/test-utils";
import type { ContainerMutationRequest } from "@tearleads/validators/request";
import { authenticate } from "../authenticate";
import { bootstrapRoot } from "../keyingWriterProjectionKit";
import { addOrganizationMember } from "../organizations/organizationMembership";
import { registerUser } from "../registerUser";
import {
  decodeServedContainerProjectionItem,
  queryContainerWriterProjectionRequest,
} from "../servedWriterProjection";
import {
  buildBareRekeyMutation,
  createPureApiChild,
  movePureApiContainer,
  rekeyPureApiContainer,
  sharePureApiContainer,
} from "./pureApiContainerOps";

interface PathKek {
  readonly containerId: string;
  readonly containerKeyEpochId: string;
  readonly parentContainerKeyEpochId: string | null;
}

/** Every level on the path pins its parent's current key epoch. */
export const isPathCurrent = (keks: readonly PathKek[]) =>
  keks.every(
    (kek, index) =>
      index === 0 ||
      kek.parentContainerKeyEpochId === keks[index - 1]?.containerKeyEpochId,
  );

/**
 * An owner's organization driven through pure API route helpers.
 * Each rotation answers with the container ids it carried, or null if refused.
 */
interface OwnedContainerTree {
  /** A signed rekey of any container that carries nothing, for posting raw. */
  readonly bareRekeyRequest: (
    containerId: string,
  ) => Promise<ContainerMutationRequest>;
  /** The same, signed by a member rather than the owner. */
  readonly bareRekeyRequestAs: (
    member: TestUser,
    containerId: string,
  ) => Promise<ContainerMutationRequest>;
  /** A signed root rekey that carries nothing, for posting raw. */
  readonly bareRootRekeyRequest: () => Promise<ContainerMutationRequest>;
  readonly close: () => void;
  readonly createChild: (parentContainerId: string) => Promise<string>;
  readonly keksOf: (containerId: string) => Promise<readonly PathKek[]>;
  readonly members: readonly TestUser[];
  readonly move: (
    containerId: string,
    destinationParentContainerId: string,
  ) => Promise<readonly string[] | null>;
  readonly organizationId: string;
  readonly owner: TestUser;
  readonly rootId: string;
  readonly rotateRoot: () => Promise<readonly string[] | null>;
  readonly share: (containerId: string, userId: string) => Promise<void>;
}

export async function createOwnedTree(
  memberCount: number,
  existingMembers: readonly TestUser[] = [],
): Promise<OwnedContainerTree> {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const members: TestUser[] = [...existingMembers];
  for (let index = 0; index < memberCount; index += 1) {
    const member = createTestUser();
    await registerUser(member);
    await authenticate(member);
    members.push(member);
  }
  const root = await bootstrapRoot(owner);
  const rootId = root.kekState.containerId;
  const organizationId = Reflect.get(root.bundle.state, "organizationId");
  if (typeof organizationId !== "string")
    throw new Error("Expected root organization");
  for (const member of members) {
    await addOrganizationMember({ actor: owner, member, organizationId });
  }
  const membersById = new Map<string, TestUser>([
    [owner.userId, owner],
    ...members.map((member): [string, TestUser] => [member.userId, member]),
  ]);

  const carriedIds = (
    response: {
      containerRekeys?: { containerId: string }[] | undefined;
    } | null,
  ) =>
    response &&
    (response.containerRekeys ?? []).map((rekey) => rekey.containerId);

  const bareRekeyRequest = async (containerId: string) =>
    (await buildBareRekeyMutation(owner, containerId)).request;

  const bareRekeyRequestAs = async (member: TestUser, containerId: string) =>
    (await buildBareRekeyMutation(member, containerId)).request;

  return {
    bareRekeyRequest,
    bareRekeyRequestAs,
    bareRootRekeyRequest: () => bareRekeyRequest(rootId),
    close: () => {},
    createChild: (parentContainerId) =>
      createPureApiChild(owner, parentContainerId),
    keksOf: async (containerId) => {
      const response = await queryContainerWriterProjectionRequest(
        containerId,
        owner.token,
      );
      if (response.status === 403 || response.status === 404) {
        return [];
      }
      if (response.status !== 200) {
        throw new Error(
          `Unexpected container projection failure (${response.status}): ${await response.text()}`,
        );
      }
      const item = decodeServedContainerProjectionItem(await response.json());
      if ("failure" in item) {
        if (item.failure.status === 403 || item.failure.status === 404) {
          return [];
        }
        throw new Error(
          `Unexpected container projection item failure (${item.failure.status}): ${item.failure.error}`,
        );
      }
      return item.projection.containerKeks;
    },
    members,
    move: async (containerId, destinationParentContainerId) =>
      carriedIds(
        await movePureApiContainer({
          containerId,
          destinationParentContainerId,
          signer: owner,
        }),
      ),
    organizationId,
    owner,
    rootId,
    rotateRoot: async () =>
      carriedIds(await rekeyPureApiContainer(owner, rootId)),
    share: async (containerId, userId) => {
      const recipient = membersById.get(userId);
      if (!recipient) {
        throw new Error(`Unknown member ${userId} for tree.share`);
      }
      await sharePureApiContainer({
        accessLevel: "write",
        containerId,
        recipient,
        signer: owner,
      });
    },
  };
}
