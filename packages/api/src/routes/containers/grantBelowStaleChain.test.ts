import { expect, test } from "bun:test";
import { buildContainerGrantRequest } from "../../../test/helpers/containers/containerGrantMutation";
import { postMutation } from "../../../test/helpers/containers/containerMutationRoutes";
import { buildRootContainerRekeyMutation } from "../../../test/helpers/containers/containerRekey";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  bootstrapRoot,
  kekStateFromContainerResponse,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registeredUser } from "../../../test/helpers/registerUser";

// #2340 finding 1. With nothing shared beneath it, a chain may sit lazily stale
// after an ancestor rotation. The first grant below it would hand a grantee a
// path it can never make current: it re-keys from its own container downward,
// never the levels above. So that grant is refused until the chain is repaired.
// `inaccessibleIntermediateRepair.test.ts` covers the SDK repairing it first.

test("a first grant is refused below a stale chain", async () => {
  const owner = await registeredUser();
  const recipient = await registeredUser();

  const root = await bootstrapRoot(owner);
  const upper = await createChildContainer({ parent: root, signer: owner });
  const upperBundle = await accessManifestFromContainerResponse(upper);
  const upperKek = await kekStateFromContainerResponse(upper);
  const lower = await createChildContainer({
    parent: { bundle: upperBundle, kekState: upperKek },
    parentPath: [root.bundle],
    signer: owner,
  });
  const lowerBundle = await accessManifestFromContainerResponse(lower);

  // Nothing below the root is granted, so it may rotate alone.
  const rotation = await buildRootContainerRekeyMutation({
    previous: root,
    signer: owner,
  });
  const rotated = await postMutation({
    path: `/containers/${root.kekState.containerId}/rekey`,
    request: rotation.request,
    token: owner.token,
  });
  expect(rotated.status, (await rotated.clone().text()).slice(0, 300)).toBe(
    200,
  );

  // `upper` now pins a retired root epoch, so a first grant on `lower` would
  // strand its grantee behind a level only the owner can re-key.
  const stranded = await postMutation({
    path: `/containers/${lower.containerId}/share`,
    request: await buildContainerGrantRequest({
      parentKekState: upperKek,
      previous: lowerBundle,
      previousContainerPath: [rotation.bundle, upperBundle, lowerBundle],
      previousKekState: await kekStateFromContainerResponse(lower),
      recipient,
      signer: owner,
    }),
    token: owner.token,
  });
  expect(stranded.status).toBe(409);
  expect(await stranded.json()).toMatchObject({
    // Not `state_stale`: no refetch clears it, the chain has to be re-keyed.
    code: "container_ancestor_rekeys_required",
    error: expect.stringContaining("parent edge is stale"),
  });
}, 120_000);
