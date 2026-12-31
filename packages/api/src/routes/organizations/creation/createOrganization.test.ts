import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  containerMetadataDocuments,
  organizationBilling,
  organizationRosterEntries,
  organizations,
  users,
} from "@tearleads/api-shared/schema";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import {
  type CreateOrganizationRequest,
  isProvisionedDocumentRequest,
  type ProvisionedDocumentRequest,
  type ProvisionedSystemContainerRequest,
} from "@tearleads/validators/request";
import {
  isCreateOrganizationResponse,
  OrganizationReadModelResponseSchema,
  OrganizationReadModelSnapshotSchema,
} from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import invariant from "invariant";
import {
  createOrganizationRequestBody,
  submitCreateOrganization,
} from "../../../../test/helpers/api";
import {
  expectOrganizationProvisioningRolledBack,
  expectProvisionedDocumentSyncReadable,
  postCreateOrganization,
  provisionedDocumentObjectId,
} from "../../../../test/helpers/organizations/provisioningFixtures";
import { registerAndAuthenticateWithOrganization } from "../../../../test/helpers/registerUser";
import { createRouteApp, routeApp } from "../../../routeApp";
import { readOrganizationReadModelCursor } from "../../../services/organizations/orgManager";

async function registeredActor(): Promise<{
  user: TestUser;
  defaultOrganizationId: string;
}> {
  const user = createTestUser();
  const defaultOrganizationId =
    await registerAndAuthenticateWithOrganization(user);
  return { user, defaultOrganizationId };
}

function provisionedTrash(
  body: CreateOrganizationRequest,
): ProvisionedSystemContainerRequest {
  const trash = body.initialSystemContainers?.[0];
  invariant(trash, "expected provisioned Trash fixture");
  return trash;
}

function provisionedDocumentId(
  trash: ProvisionedSystemContainerRequest,
): string {
  const documentId = Reflect.get(
    trash.initialMetadataSync.outgoingUpdates[0]?.writeHeader ?? {},
    "objectId",
  );
  invariant(typeof documentId === "string", "expected metadata document id");
  return documentId;
}

function expectProvisionedProfileReadable(input: {
  create: ProvisionedDocumentRequest;
  user: TestUser;
}) {
  const initialUpdate = input.create.initialSync.outgoingUpdates[0];
  invariant(initialUpdate, "expected initial document update");
  return expectProvisionedDocumentSyncReadable({
    contentKeyBundle: input.create.contentKeyBundle,
    documentId: provisionedDocumentObjectId(input.create),
    initialUpdate,
    user: input.user,
    verifyCaughtUp: true,
  });
}

test("POST /organizations provisions an additional organization for the caller", async () => {
  const { user, defaultOrganizationId } = await registeredActor();

  const body = await createOrganizationRequestBody(user);
  const res = await submitCreateOrganization(user, body);

  expect(res.status).toBe(200);
  const json = await res.json();
  invariant(isCreateOrganizationResponse(json), "expected provisioning body");
  expect(json.userId).toBe(user.userId);
  expect(json.organizationId).toBe(body.organizationId);
  expect(json.organizationId).not.toBe(defaultOrganizationId);
  expect(json.rootContainerId).toBe(body.rootContainerId);
  expect(json.rootMetadataAccessEpoch).toBe(1);
  expect(json.rootMetadataAccessStateHash.length).toBeGreaterThan(0);

  const [org] = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, body.organizationId));
  invariant(org, "expected the new organization row");

  const [roster] = await db
    .select({ status: organizationRosterEntries.status })
    .from(organizationRosterEntries)
    .where(
      and(
        eq(organizationRosterEntries.organizationId, body.organizationId),
        eq(organizationRosterEntries.userId, user.userId),
      ),
    );
  invariant(roster, "expected the caller on the new organization roster");
});

test("POST /organizations notifies the caller's other sessions to discover the new root", async () => {
  const { user } = await registeredActor();
  const publishedEvents: Array<Record<string, unknown>> = [];
  const app = createRouteApp({
    publish: async (event) => {
      if (event.type === "shared_with_you") publishedEvents.push(event);
    },
  });
  const body = await createOrganizationRequestBody(user);

  const res = await postCreateOrganization(app, user, body);

  expect(res.status).toBe(200);
  expect(publishedEvents).toHaveLength(1);
  const event = publishedEvents[0];
  expect(Reflect.get(event ?? {}, "type")).toBe("shared_with_you");
  expect(Reflect.get(event ?? {}, "userId")).toBe(user.userId);
  const origin = Reflect.get(event ?? {}, "origin");
  invariant(
    typeof origin === "object" && origin !== null,
    "expected event origin",
  );
  expect(Reflect.get(origin, "userId")).toBe(user.userId);
  expect(Reflect.get(origin, "sessionId")).toBeString();
});

test("POST /organizations succeeds when the realtime discovery hint cannot publish", async () => {
  const { user } = await registeredActor();
  const app = createRouteApp({
    publish: async () => {
      throw new Error("publish transport unavailable");
    },
  });
  const body = await createOrganizationRequestBody(user);

  const res = await postCreateOrganization(app, user, body);

  expect(res.status).toBe(200);
});

test("POST /organizations starts the new organization on local billing", async () => {
  const { user } = await registeredActor();

  const body = await createOrganizationRequestBody(user);
  const res = await submitCreateOrganization(user, body);
  expect(res.status).toBe(200);

  const [billing] = await db
    .select({ status: organizationBilling.status })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, body.organizationId));
  invariant(billing, "expected a billing row for the new organization");
  expect(billing.status).toBe("local");
});

test("POST /organizations atomically stores profile bodies readable on local billing", async () => {
  const { user } = await registeredActor();
  const body = await createOrganizationRequestBody(user, {
    includeOrganizationProfileDocument: true,
    includeRosterProfileDocument: true,
  });
  const rosterProfile = body.initialRosterProfileDocument;
  const organizationProfile = body.initialOrganizationProfileDocument;
  invariant(
    isProvisionedDocumentRequest(rosterProfile),
    "expected initial roster profile",
  );
  invariant(
    isProvisionedDocumentRequest(organizationProfile),
    "expected initial organization profile",
  );
  const rosterProfileUpdate = rosterProfile.initialSync.outgoingUpdates[0];
  const organizationProfileUpdate =
    organizationProfile.initialSync.outgoingUpdates[0];
  invariant(rosterProfileUpdate, "expected initial roster profile update");
  invariant(
    organizationProfileUpdate,
    "expected initial organization profile update",
  );

  const createResponse = await submitCreateOrganization(user, body);
  expect(createResponse.status).toBe(200);
  const createResponseBody = await createResponse.json();
  invariant(
    isCreateOrganizationResponse(createResponseBody),
    "expected provisioning body",
  );
  expect(createResponseBody.committedProfileUpdateIds).toEqual([
    rosterProfileUpdate.id,
    organizationProfileUpdate.id,
  ]);
  const readModel = OrganizationReadModelSnapshotSchema.parse(
    createResponseBody.readModel,
  );
  expect(readModel.organizationId).toBe(body.organizationId);
  expect(await readOrganizationReadModelCursor(db, body.organizationId)).toBe(
    readModel.nextCursor,
  );
  const deltaResponse = await routeApp.request(
    `/organizations/${body.organizationId}/read-model?${new URLSearchParams({ cursor: readModel.nextCursor })}`,
    { headers: { Authorization: `Bearer ${user.token}` } },
  );
  expect(deltaResponse.status).toBe(200);
  expect(
    OrganizationReadModelResponseSchema.parse(await deltaResponse.json()),
  ).toMatchObject({
    mode: "delta",
    nextCursor: readModel.nextCursor,
    lanes: {},
  });

  const [billing] = await db
    .select({ status: organizationBilling.status })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, body.organizationId));
  expect(billing?.status).toBe("local");

  await expectProvisionedProfileReadable({ create: rosterProfile, user });
  await expectProvisionedProfileReadable({
    create: organizationProfile,
    user,
  });
});

test("POST /organizations rolls back when an initial profile body is tampered", async () => {
  const { user } = await registeredActor();
  const body = await createOrganizationRequestBody(user, {
    includeOrganizationProfileDocument: true,
    includeRosterProfileDocument: true,
  });
  const profile = body.initialOrganizationProfileDocument;
  invariant(
    isProvisionedDocumentRequest(profile),
    "expected initial organization profile",
  );
  const initialUpdate = profile.initialSync.outgoingUpdates[0];
  invariant(initialUpdate, "expected initial organization profile update");
  initialUpdate.encryptedData = `${initialUpdate.encryptedData}:tampered`;

  const response = await submitCreateOrganization(user, body);
  expect(response.status).toBe(400);

  await expectOrganizationProvisioningRolledBack({
    documentId: provisionedDocumentObjectId(profile),
    organizationId: body.organizationId,
  });
});

test("POST /organizations atomically stores provisioned Trash metadata readable on local billing", async () => {
  const { user } = await registeredActor();
  const body = await createOrganizationRequestBody(user, {
    includeTrashSystemContainer: true,
  });
  const trash = provisionedTrash(body);
  const initialUpdate = trash.initialMetadataSync.outgoingUpdates[0];
  invariant(initialUpdate, "expected initial metadata update");
  const documentId = provisionedDocumentId(trash);

  const createResponse = await submitCreateOrganization(user, body);
  expect(createResponse.status).toBe(200);

  const [billing] = await db
    .select({ status: organizationBilling.status })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, body.organizationId));
  expect(billing?.status).toBe("local");
  const [metadataBinding] = await db
    .select({ documentId: containerMetadataDocuments.documentId })
    .from(containerMetadataDocuments)
    .where(eq(containerMetadataDocuments.documentId, documentId));
  expect(metadataBinding?.documentId).toBe(documentId);

  await expectProvisionedDocumentSyncReadable({
    contentKeyBundle: trash.metadataDocument.contentKeyBundle,
    documentId,
    initialUpdate,
    user,
  });
});

test("POST /organizations rolls back provisioning when initial Trash metadata is tampered", async () => {
  const { user } = await registeredActor();
  const body = await createOrganizationRequestBody(user, {
    includeTrashSystemContainer: true,
  });
  const trash = provisionedTrash(body);
  const initialUpdate = trash.initialMetadataSync.outgoingUpdates[0];
  invariant(initialUpdate, "expected initial metadata update");
  const documentId = provisionedDocumentId(trash);
  const containerId = Reflect.get(trash.container.event, "objectId");
  invariant(typeof containerId === "string", "expected Trash container id");
  initialUpdate.encryptedData = `${initialUpdate.encryptedData}:tampered`;

  const response = await submitCreateOrganization(user, body);
  expect(response.status).toBe(400);

  await expectOrganizationProvisioningRolledBack({
    containerId,
    documentId,
    organizationId: body.organizationId,
  });
});

test("POST /organizations leaves the caller's default organization unchanged", async () => {
  const { user, defaultOrganizationId } = await registeredActor();

  const body = await createOrganizationRequestBody(user);
  const res = await submitCreateOrganization(user, body);
  expect(res.status).toBe(200);

  const [row] = await db
    .select({ defaultOrganizationId: users.defaultOrganizationId })
    .from(users)
    .where(eq(users.id, user.userId));
  invariant(row, "expected the user row");
  expect(row.defaultOrganizationId).toBe(defaultOrganizationId);
});

test("POST /organizations links a replacement only after purge completion", async () => {
  const { user, defaultOrganizationId } = await registeredActor();
  const body = await createOrganizationRequestBody(user, {
    replacesOrganizationId: defaultOrganizationId,
  });
  await db
    .update(organizationBilling)
    .set({ purgeStartedAt: new Date(), status: "deleting" })
    .where(eq(organizationBilling.organizationId, defaultOrganizationId));

  expect((await submitCreateOrganization(user, body)).status).toBe(409);

  await db
    .update(organizationBilling)
    .set({ purgedAt: new Date(), status: "purged" })
    .where(eq(organizationBilling.organizationId, defaultOrganizationId));
  const response = await submitCreateOrganization(user, body);
  expect(response.status).toBe(200);
  const provisioned: unknown = await response.json();
  invariant(isCreateOrganizationResponse(provisioned), "expected replacement");
  expect(provisioned.organizationId).toBe(body.organizationId);

  const [row] = await db
    .select({ defaultOrganizationId: users.defaultOrganizationId })
    .from(users)
    .where(eq(users.id, user.userId));
  expect(row?.defaultOrganizationId).toBe(defaultOrganizationId);

  const retryResponse = await submitCreateOrganization(user, body);
  expect(retryResponse.status).toBe(200);
  expect(await retryResponse.json()).toEqual(provisioned);
  const [replacementLink] = await db
    .select({
      replacementOrganizationId: organizationBilling.replacementOrganizationId,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, defaultOrganizationId));
  expect(replacementLink?.replacementOrganizationId).toBe(body.organizationId);
  expect(
    await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, body.organizationId)),
  ).toHaveLength(1);
});

test("POST /organizations rejects provisioning for a different user", async () => {
  const { user } = await registeredActor();

  const body = await createOrganizationRequestBody(user);
  const res = await submitCreateOrganization(user, {
    ...body,
    userId: crypto.randomUUID(),
  });

  expect(res.status).toBe(403);
});

test("POST /organizations requires authentication", async () => {
  const res = await routeApp.request("/organizations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });

  expect(res.status).toBe(401);
});
