import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  accessEvents,
  containerSyncTombstones,
  containers,
  documents,
} from "@tearleads/api-shared/schema";
import type { TestUser } from "@tearleads/test-utils";
import type { ContainerDeleteRequest } from "@tearleads/validators/request";
import { isContainerDeleteResponse } from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import invariant from "invariant";
import {
  buildCreateRequest,
  withMetadataDocumentForCreate,
} from "../../../test/helpers/containers/containerCreateRequests";
import {
  buildContainerDeleteRequest,
  postContainerDelete,
} from "../../../test/helpers/containers/containerDelete";
import {
  grantUserAccess,
  storedContainerFixture,
  TEST_CONTACTS_SYSTEM_SLOT,
} from "../../../test/helpers/containers/containerMutationRoutes";
import {
  buildReciteRequest,
  createReciteScenario,
  postRecite,
} from "../../../test/helpers/containers/containerRecite";
import { postJson } from "../../../test/helpers/containers/postJson";
import { seedCurrentDocumentLink } from "../../../test/helpers/documents/currentDocumentLinks";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  asVerifiedContainerManifest,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { setTestOrganizationBillingLocal } from "../../../test/helpers/organizations/organizationBilling";
import { addOrganizationMember } from "../../../test/helpers/organizations/organizationMembership";
import { shareWithNewGroup } from "../../../test/helpers/principals/groupPolicyContainerCommits";
import { registeredUser } from "../../../test/helpers/registerUser";
import { getStoredAccessEventByObjectType } from "../../access/read/accessManifestStore";
import { routeApp } from "../../routeApp";

function storedDeletions(containerId: string) {
  return db
    .select({ body: accessEvents.body, eventHash: accessEvents.eventHash })
    .from(accessEvents)
    .where(
      and(
        eq(accessEvents.objectId, containerId),
        eq(accessEvents.eventType, "container.delete"),
      ),
    );
}

async function isLive(containerId: string): Promise<boolean> {
  const rows = await db
    .select({ id: containers.id })
    .from(containers)
    .where(eq(containers.id, containerId));
  return rows.length === 1;
}

/** Nothing of a refused deletion stays: the folder lives and no event is kept. */
async function expectRefused(input: {
  readonly containerId: string;
  readonly request: ContainerDeleteRequest;
  readonly status: number;
  readonly user: TestUser;
}): Promise<unknown> {
  const { containerId, request, status, user } = input;
  const response = await postContainerDelete(containerId, user, request);
  const body = await response.json();
  expect({ body, status: response.status }).toMatchObject({ status });
  expect(await isLive(containerId)).toBe(true);
  expect(await storedDeletions(containerId)).toEqual([]);
  return body;
}

test("an admin's signed deletion removes the folder and keeps the event", async () => {
  const { child, owner, root } = await createReciteScenario();
  const { containerId } = child;
  const request = await buildContainerDeleteRequest({
    path: [root.bundle, child.accessManifest],
    signer: owner,
  });
  const response = await postContainerDelete(containerId, owner, request);
  expect(response.status, await response.clone().text()).toBe(200);
  expect(isContainerDeleteResponse(await response.json())).toBe(true);

  expect(await isLive(containerId)).toBe(false);
  expect(
    await db
      .select({ reason: containerSyncTombstones.reason })
      .from(containerSyncTombstones)
      .where(eq(containerSyncTombstones.containerId, containerId)),
  ).toEqual([{ reason: "deleted" }]);
  // The event is read back as it was signed.
  const stored = await getStoredAccessEventByObjectType({
    eventType: "container.delete",
    executor: db,
    objectId: containerId,
    objectKind: "container",
  });
  expect<unknown>(stored?.event).toEqual(request.event);
  expect<unknown>(stored?.body).toEqual(request.body);

  // A client that lost the answer learns that the folder is gone.
  const again = await postContainerDelete(containerId, owner, request);
  expect(again.status).toBe(404);
  expect(await again.json()).toEqual({
    code: "container_not_found",
    error: "Container not found",
  });
  expect(await storedDeletions(containerId)).toHaveLength(1);
});

test("nothing is deleted without a signature", async () => {
  const { child, owner } = await createReciteScenario();
  const { containerId } = child;
  const headers = {
    Authorization: `Bearer ${owner.token}`,
    "Content-Type": "application/json",
  };
  const plain = await routeApp.request(`/containers/${containerId}`, {
    headers,
    method: "DELETE",
  });
  expect(plain.status).toBe(404);
  const empty = await routeApp.request(`/containers/${containerId}/delete`, {
    body: "{}",
    headers,
    method: "POST",
  });
  expect(empty.status).toBe(400);
  expect(await isLive(containerId)).toBe(true);
});

test("a deletion signed for an older path is refused as stale", async () => {
  const { child, owner, root } = await createReciteScenario();
  const path = [root.bundle, child.accessManifest];
  const request = await buildContainerDeleteRequest({ path, signer: owner });
  const recited = await postRecite(
    child.containerId,
    owner,
    await buildReciteRequest({ path, signer: owner }),
  );
  expect(recited.status).toBe(200);
  expect(
    await expectRefused({
      containerId: child.containerId,
      request,
      status: 409,
      user: owner,
    }),
  ).toMatchObject({ code: "container_mutation_state_stale" });
});

test("a path without its root is refused as stale", async () => {
  const { child, owner } = await createReciteScenario();
  const body = await expectRefused({
    containerId: child.containerId,
    request: await buildContainerDeleteRequest({
      path: [child.accessManifest],
      signer: owner,
    }),
    status: 409,
    user: owner,
  });
  expect(body).toMatchObject({ code: "container_mutation_state_stale" });
});

test("only an admin deletes, and only by an own signature", async () => {
  const { child, owner, root } = await createReciteScenario();
  const writer = await registeredUser();
  const shared = await grantUserAccess({
    accessLevel: "write",
    ancestors: [root.bundle],
    container: storedContainerFixture(child, root),
    parentKekState: root.kekState,
    recipient: writer,
    signer: owner,
  });
  const path = [root.bundle, shared.bundle];
  const { containerId } = child;
  const byOwner = await buildContainerDeleteRequest({ path, signer: owner });
  const byWriter = await buildContainerDeleteRequest({ path, signer: writer });
  const refusals = [
    { request: byWriter, user: writer },
    // Another's signature lends nobody access, in neither direction.
    { request: byOwner, user: writer },
    { request: byWriter, user: owner },
    // The signature covers the event, so it cannot be moved to another one.
    {
      request: {
        ...byOwner,
        event: { ...byOwner.event, eventId: crypto.randomUUID() },
      },
      user: owner,
    },
  ];
  for (const refusal of refusals) {
    await expectRefused({ containerId, status: 403, ...refusal });
  }
});

test("a deletion counts only for the folder and the kind of event it names", async () => {
  const { child, owner, root } = await createReciteScenario();
  const other = await createChildContainer({ parent: root, signer: owner });
  const { containerId } = child;
  const path = [root.bundle, child.accessManifest];
  await expectRefused({
    containerId,
    request: await buildContainerDeleteRequest({
      path: [root.bundle, other.accessManifest],
      signer: owner,
    }),
    status: 400,
    user: owner,
  });
  await expectRefused({
    containerId,
    request: await buildReciteRequest({ path, signer: owner }),
    status: 400,
    user: owner,
  });
  const rootId = root.kekState.containerId;
  await expectRefused({
    containerId: rootId,
    request: await buildContainerDeleteRequest({
      path: [root.bundle],
      signer: owner,
    }),
    status: 400,
    user: owner,
  });
});

test("a signed event that contradicts its own path is refused", async () => {
  const { child, owner, root } = await createReciteScenario();
  const cases = [
    {
      altered: { previousManifestHash: root.bundle.manifestHash },
      status: 409,
    },
    {
      altered: {
        dependencyManifestHashes: [child.accessManifest.manifestHash],
      },
      status: 409,
    },
    { altered: { organizationId: crypto.randomUUID() }, status: 400 },
  ];
  for (const { altered, status } of cases) {
    await expectRefused({
      containerId: child.containerId,
      request: await buildContainerDeleteRequest({
        altered,
        path: [root.bundle, child.accessManifest],
        signer: owner,
      }),
      status,
      user: owner,
    });
  }
});

test("a folder that holds another is not deleted, and its event is not kept", async () => {
  const { child, owner, root } = await createReciteScenario();
  await createChildContainer({
    parent: storedContainerFixture(child, root),
    parentPath: [root.bundle],
    signer: owner,
  });
  const body = await expectRefused({
    containerId: child.containerId,
    request: await buildContainerDeleteRequest({
      path: [root.bundle, child.accessManifest],
      signer: owner,
    }),
    status: 409,
    user: owner,
  });
  expect(body).toEqual({ error: "Container has child containers" });
});

test("an admin through a group can sign and delete the folder", async () => {
  const { child, owner, root } = await createReciteScenario();
  const groupAdmin = await registeredUser();
  const { organizationId } = asVerifiedContainerManifest(root.bundle).state;
  await addOrganizationMember({
    actor: owner,
    member: groupAdmin,
    organizationId,
  });
  const { shared } = await shareWithNewGroup({
    accessLevel: "admin",
    ancestors: [root.bundle],
    head: child,
    members: [{ userId: groupAdmin.userId }],
    parentKekState: root.kekState,
    signer: owner,
  });
  const request = await buildContainerDeleteRequest({
    path: [root.bundle, shared.accessManifest],
    signer: groupAdmin,
  });
  const response = await postContainerDelete(
    child.containerId,
    groupAdmin,
    request,
  );
  expect(response.status, await response.clone().text()).toBe(200);
  expect(await isLive(child.containerId)).toBe(false);
  expect(await storedDeletions(child.containerId)).toHaveLength(1);
});

async function refuseSignedDelete(input: {
  readonly altered?: Parameters<
    typeof buildContainerDeleteRequest
  >[0]["altered"];
  readonly containerId: string;
  readonly path: Parameters<typeof buildContainerDeleteRequest>[0]["path"];
  readonly status: number;
  readonly user: TestUser;
}) {
  const { altered, containerId, path, status, user } = input;
  return expectRefused({
    containerId,
    request: await buildContainerDeleteRequest({
      ...(altered ? { altered } : {}),
      path,
      signer: user,
    }),
    status,
    user,
  });
}

test("a folder with a signed system slot or a linked note keeps no event", async () => {
  const { child, owner, root } = await createReciteScenario();
  const slotContainerId = crypto.randomUUID();
  const created = await postJson({
    path: "/containers/with-metadata-document",
    request: {
      ...(await withMetadataDocumentForCreate({
        container: await buildCreateRequest({
          containerId: slotContainerId,
          parent: root.bundle,
          parentKekState: root.kekState,
          signer: owner,
          systemSlot: TEST_CONTACTS_SYSTEM_SLOT,
        }),
        parent: root.bundle,
        signer: owner,
      })),
      systemSlot: TEST_CONTACTS_SYSTEM_SLOT,
    },
    token: owner.token,
  });
  expect(created.status, await created.clone().text()).toBe(200);
  const { container: createdSlot } = (await created.json()) as {
    readonly container: Parameters<
      typeof accessManifestFromContainerResponse
    >[0];
  };
  const slotManifest = await accessManifestFromContainerResponse(createdSlot);
  expect(
    await refuseSignedDelete({
      containerId: slotContainerId,
      path: [root.bundle, slotManifest],
      status: 400,
      user: owner,
    }),
  ).toEqual({ error: "a container with a system slot cannot be deleted" });

  const noteId = crypto.randomUUID();
  await db.insert(documents).values({
    createdByFingerprint: owner.fingerprint,
    id: noteId,
  });
  await seedCurrentDocumentLink({
    containerId: child.containerId,
    documentId: noteId,
  });
  expect(
    await refuseSignedDelete({
      containerId: child.containerId,
      path: [root.bundle, child.accessManifest],
      status: 409,
      user: owner,
    }),
  ).toEqual({ error: "Container has linked documents" });
});

test("billing refusal and duplicate event IDs keep container and events intact", async () => {
  const { child, owner, root } = await createReciteScenario();
  const { organizationId } = asVerifiedContainerManifest(root.bundle).state;
  const second = await createChildContainer({ parent: root, signer: owner });
  // Reuse an eventId already stored on the root's creation event.
  const [existingEvent] = await db
    .select({ eventId: accessEvents.eventId })
    .from(accessEvents)
    .where(eq(accessEvents.objectId, root.kekState.containerId))
    .limit(1);
  invariant(existingEvent, "expected existing root creation event");

  const altered = { eventId: existingEvent.eventId };
  // A duplicate eventId on a live empty folder fails with 409 and rolls back.
  expect(
    await refuseSignedDelete({
      altered,
      containerId: second.containerId,
      path: [root.bundle, second.accessManifest],
      status: 409,
      user: owner,
    }),
  ).toMatchObject({ error: "Container state changed concurrently" });

  // Billing refusal (402) takes precedence over a reused eventId.
  await setTestOrganizationBillingLocal(organizationId);
  expect(
    await refuseSignedDelete({
      altered,
      containerId: child.containerId,
      path: [root.bundle, child.accessManifest],
      status: 402,
      user: owner,
    }),
  ).toMatchObject({ reason: "billing_inactive" });
});
