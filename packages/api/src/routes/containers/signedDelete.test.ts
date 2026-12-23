import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  accessEvents,
  containerSyncTombstones,
  containers,
} from "@tearleads/api-shared/schema";
import type { TestUser } from "@tearleads/test-utils";
import type { ContainerDeleteRequest } from "@tearleads/validators/request";
import { isContainerDeleteResponse } from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import {
  buildContainerDeleteRequest,
  postContainerDelete,
} from "../../../test/helpers/containerDelete";
import {
  grantUserAccess,
  storedContainerFixture,
} from "../../../test/helpers/containerMutationRoutes";
import {
  buildReciteRequest,
  createReciteScenario,
  postRecite,
} from "../../../test/helpers/containerRecite";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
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
