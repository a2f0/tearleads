import { expect, test } from "bun:test";
import type { TestUser } from "@tearleads/test-utils";
import type { ContainerMutationRequest } from "@tearleads/validators/request";
import { shareRoot } from "../../../test/helpers/blobs/staleBundleHealKit";
import { buildContainerGrantRequest } from "../../../test/helpers/containers/containerGrantMutation";
import {
  expectMutationSuccess,
  postMutation,
} from "../../../test/helpers/containers/containerMutationRoutes";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  bootstrapRoot,
  kekStateFromContainerResponse,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registeredUser } from "../../../test/helpers/registerUser";
import {
  decodeServedContainerProjection,
  queryContainerWriterProjectionRequest,
} from "../../../test/helpers/servedWriterProjection";

/** The owner and `recipientCount` grantees, registered in order, and a child. */
async function rootWithChild(recipientCount: number) {
  const owner = await registeredUser();
  const recipients: TestUser[] = [];
  for (let index = 0; index < recipientCount; index += 1) {
    recipients.push(await registeredUser());
  }
  const root = await bootstrapRoot(owner);
  const child = await createChildContainer({ parent: root, signer: owner });
  const childBundle = await accessManifestFromContainerResponse(child);
  return { child, childBundle, owner, recipients, root };
}

const share = async (
  owner: TestUser,
  containerId: string,
  request: ContainerMutationRequest,
) =>
  expectMutationSuccess(
    await postMutation({
      path: `/containers/${containerId}/share`,
      request,
      token: owner.token,
    }),
  );

// Share the folder, then share the subfolder: the parent head advances without
// a KEK rotation, so the child's key epoch still cites the superseded parent
// manifest. The signed-citation binding must still resolve that evidence.
test("a child share succeeds after its parent head advanced", async () => {
  const {
    child,
    childBundle,
    owner,
    recipients: [recipient],
    root,
  } = await rootWithChild(1);
  if (!recipient) throw new Error("expected a recipient");
  const childKek = await kekStateFromContainerResponse(child);

  const rootResponse = await shareRoot({ owner, recipient, root });
  const advancedRoot = await accessManifestFromContainerResponse(rootResponse);

  await share(
    owner,
    child.containerId,
    await buildContainerGrantRequest({
      parentKekState: await kekStateFromContainerResponse(rootResponse),
      previous: childBundle,
      previousContainerPath: [advancedRoot, childBundle],
      previousKekState: childKek,
      recipient,
      signer: owner,
    }),
  );
});

// The same path with the child's creation manifest already in the process-wide
// verification cache, where `verifyBundle` short-circuits instead of recursing
// into the citations it would otherwise materialize.
test("a warm-cache child share succeeds after its parent head advanced", async () => {
  const {
    child,
    childBundle,
    owner,
    recipients: [first, second],
    root,
  } = await rootWithChild(2);
  if (!first || !second) throw new Error("expected two recipients");

  const warmedResponse = await share(
    owner,
    child.containerId,
    await buildContainerGrantRequest({
      parentKekState: root.kekState,
      previous: childBundle,
      previousContainerPath: [root.bundle, childBundle],
      previousKekState: await kekStateFromContainerResponse(child),
      recipient: first,
      signer: owner,
    }),
  );

  const rootResponse = await shareRoot({ owner, recipient: first, root });

  await share(
    owner,
    child.containerId,
    await buildContainerGrantRequest({
      containerManifestHistory: [childBundle],
      parentKekState: await kekStateFromContainerResponse(rootResponse),
      previous: await accessManifestFromContainerResponse(warmedResponse),
      previousContainerPath: [
        await accessManifestFromContainerResponse(rootResponse),
        await accessManifestFromContainerResponse(warmedResponse),
      ],
      previousKekState: await kekStateFromContainerResponse(warmedResponse),
      recipient: second,
      signer: owner,
    }),
  );
});

// The cited parent manifest now sits two heads below the current one, so the
// intermediate is already process-cached when the child is verified. The
// creation citation must still resolve rather than depending on cache warmth.
test("a child share succeeds after its parent head advanced twice", async () => {
  const {
    child,
    childBundle,
    owner,
    recipients: [r1, r2, r3],
    root,
  } = await rootWithChild(3);
  if (!r1 || !r2 || !r3) throw new Error("expected three recipients");

  // root_v1 -> root_v2
  const v2 = await shareRoot({ owner, recipient: r1, root });

  // root_v2 -> root_v3  (v2 is now process-cached)
  const v3 = await share(
    owner,
    root.kekState.containerId,
    await buildContainerGrantRequest({
      containerManifestHistory: [root.bundle],
      parentKekState: null,
      previous: await accessManifestFromContainerResponse(v2),
      previousContainerPath: [await accessManifestFromContainerResponse(v2)],
      previousKekState: await kekStateFromContainerResponse(v2),
      recipient: r2,
      signer: owner,
    }),
  );

  // child still cites root_v1, which is now TWO levels below the head
  await share(
    owner,
    child.containerId,
    await buildContainerGrantRequest({
      parentKekState: await kekStateFromContainerResponse(v3),
      previous: childBundle,
      previousContainerPath: [
        await accessManifestFromContainerResponse(v3),
        childBundle,
      ],
      previousKekState: await kekStateFromContainerResponse(child),
      recipient: r3,
      signer: owner,
    }),
  );
});

// Read-first ordering: a writer-projection query warms both the child's creation
// manifest and the current parent head into the process-wide verification cache
// before either share runs, so `verifyBundle` short-circuits on both.
test("a child share succeeds after a projection read warmed the cache", async () => {
  const {
    child,
    childBundle,
    owner,
    recipients: [first, second],
    root,
  } = await rootWithChild(2);
  if (!first || !second) throw new Error("expected two recipients");

  const warmed = await queryContainerWriterProjectionRequest(
    child.containerId,
    owner.token,
  );
  expect(warmed.status, await warmed.clone().text()).toBe(200);
  decodeServedContainerProjection(await warmed.json());

  const rootResponse = await shareRoot({ owner, recipient: first, root });

  await share(
    owner,
    child.containerId,
    await buildContainerGrantRequest({
      parentKekState: await kekStateFromContainerResponse(rootResponse),
      previous: childBundle,
      previousContainerPath: [
        await accessManifestFromContainerResponse(rootResponse),
        childBundle,
      ],
      previousKekState: await kekStateFromContainerResponse(child),
      recipient: second,
      signer: owner,
    }),
  );
});
