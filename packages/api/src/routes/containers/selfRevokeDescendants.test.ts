import { expect, test } from "bun:test";
import {
  buildRekeyRequest,
  buildRevokeRequest,
} from "../../../test/helpers/containers/containerMutationRotations";
import { postMutation } from "../../../test/helpers/containers/containerMutationRoutes";
import {
  createOwnedTree,
  isPathCurrent,
} from "../../../test/helpers/containers/ownedContainerTree";
import {
  deriveRotatedContainerState,
  fetchContainerProjection,
  revokePureApiContainer,
  sharePureApiContainer,
} from "../../../test/helpers/containers/pureApiContainerOps";

async function setupSelfRevokeChain(options?: {
  readonly shareIntermediateWithRevoker?: boolean;
}) {
  const tree = await createOwnedTree(2);
  const [revoker, writer] = tree.members;
  if (!revoker || !writer) {
    tree.close();
    throw new Error("Expected members");
  }
  try {
    const container = await tree.createChild(tree.rootId);
    const intermediate = await tree.createChild(container);
    const leaf = await tree.createChild(intermediate);
    await tree.share(leaf, writer.userId);
    if (options?.shareIntermediateWithRevoker) {
      await tree.share(intermediate, revoker.userId);
    }
    await sharePureApiContainer({
      accessLevel: "admin",
      containerId: container,
      recipient: revoker,
      signer: tree.owner,
    });
    return { container, intermediate, leaf, revoker, tree };
  } catch (error) {
    tree.close();
    throw error;
  }
}

async function expectRevokeRepairedIntermediate(input: {
  readonly completed: Awaited<ReturnType<typeof revokePureApiContainer>>;
  readonly intermediate: string;
  readonly leaf: string;
  readonly tree: Awaited<ReturnType<typeof createOwnedTree>>;
}) {
  expect(
    input.completed?.containerRekeys?.map((rekey) => rekey.containerId),
  ).toEqual([input.intermediate]);
  expect(
    isPathCurrent((await input.tree.keksOf(input.leaf)).slice(0, -1)),
  ).toBe(true);
}

test("self-revoke refuses clearly without stranding a deeper grantee", async () => {
  const { container, intermediate, leaf, revoker, tree } =
    await setupSelfRevokeChain();
  try {
    const before = await tree.keksOf(leaf);

    const containerProj = await fetchContainerProjection(revoker, container);
    const bareRevoke = await buildRevokeRequest({
      parentKekState: containerProj.parentKekState,
      previous: containerProj.bundle,
      previousContainerPath: containerProj.path,
      previousKekState: containerProj.kekState,
      revokedUser: revoker,
      signer: revoker,
    });
    const bareResponse = await postMutation({
      path: `/containers/${container}/revoke`,
      request: bareRevoke,
      token: revoker.token,
    });
    expect(bareResponse.status).toBe(409);
    const bareBody = await bareResponse.json();
    expect(bareBody).toMatchObject({
      code: "container_descendant_rekeys_inaccessible",
      requiredContainerIds: [intermediate],
    });
    expect(JSON.stringify(bareBody)).toContain(
      "Ask an administrator or another writer",
    );
    expect(await tree.keksOf(leaf)).toEqual(before);

    // A custom client can skip the empty first submit and attach a carried
    // rekey signed against the post-revoke path. Existing cryptographic batch
    // preflight must reject its lost authority with 403.
    const rotatedContainer = await deriveRotatedContainerState({
      parentBundle: containerProj.path.at(-2) ?? null,
      parentKekState: containerProj.parentKekState,
      paths: [containerProj.path],
      previous: containerProj.bundle,
      request: bareRevoke,
    });
    const intermediateProj = await fetchContainerProjection(
      revoker,
      intermediate,
    );
    const postRevokePath = [
      ...containerProj.path.slice(0, -1),
      rotatedContainer.bundle,
      intermediateProj.bundle,
    ];
    const forgedCarriedRekey = await buildRekeyRequest({
      parentKekState: rotatedContainer.kekState,
      previous: intermediateProj.bundle,
      previousContainerPath: postRevokePath,
      previousKekState: intermediateProj.kekState,
      signer: revoker,
    });
    const forgedResponse = await postMutation({
      path: `/containers/${container}/revoke`,
      request: {
        ...bareRevoke,
        containerRekeys: [forgedCarriedRekey],
      },
      token: revoker.token,
    });
    expect(forgedResponse.status).toBe(403);
    expect(await tree.keksOf(leaf)).toEqual(before);

    // The same revoke succeeds when an authorized member carries the repairs.
    const completed = await revokePureApiContainer({
      containerId: container,
      revokedUser: revoker,
      signer: tree.owner,
    });
    await expectRevokeRepairedIntermediate({
      completed,
      intermediate,
      leaf,
      tree,
    });
  } finally {
    tree.close();
  }
}, 180_000);

test("self-revoke can carry repairs through a retained descendant grant", async () => {
  const { container, intermediate, leaf, revoker, tree } =
    await setupSelfRevokeChain({ shareIntermediateWithRevoker: true });
  try {
    const completed = await revokePureApiContainer({
      containerId: container,
      revokedUser: revoker,
      signer: revoker,
    });
    await expectRevokeRepairedIntermediate({
      completed,
      intermediate,
      leaf,
      tree,
    });
  } finally {
    tree.close();
  }
}, 180_000);
