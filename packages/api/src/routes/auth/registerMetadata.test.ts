import { afterAll, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { containers, organizations, users } from "@tearleads/api-shared/schema";
import { deriveOrganizationMetadataContainerSystemSlot } from "@tearleads/crypto";
import { OrganizationReadModelSnapshotSchema } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import {
  buildRegistrationRequest,
  expectRegistrationRejected,
  postRegistration,
} from "../../../test/helpers/auth/registrationFixtures";
import { del } from "../../adapters/keyValueStore";
import { readOrganizationReadModelCursor } from "../../services/organizations/orgManager";
import { listOrganizationContainerGrantRows } from "../../workflows/organizations/containerGrants";

const fingerprints: string[] = [];
afterAll(async () => {
  await Promise.all(fingerprints.map((fingerprint) => del(fingerprint)));
});

test.each([false, true])(
  "POST /auth/register always provisions metadata with reserved grants (profile=%s)",
  async (includeOrganizationProfileDocument) => {
    // Group-name keying requires this root even without an organization profile.
    const { body: requestBody, fingerprint } = await buildRegistrationRequest({
      includeOrganizationProfileDocument,
    });
    fingerprints.push(fingerprint);

    const response = await postRegistration(requestBody);
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json();
    invariant(
      typeof body.organizationMetadataContainerId === "string",
      "expected organization metadata container id",
    );
    expect(body.organizationMetadataContainer.container.containerId).toBe(
      body.organizationMetadataContainerId,
    );
    expect(body.organizationMetadataContainer.container.parentId).toBeNull();
    const [metadata] = await db
      .select()
      .from(containers)
      .where(eq(containers.id, body.organizationMetadataContainerId));
    expect(metadata).toMatchObject({
      organizationId: body.organizationId,
      parentId: null,
      depth: 0,
    });
    const [organization] = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, body.organizationId));
    expect(organization?.profileDocumentId).toBe(
      includeOrganizationProfileDocument
        ? body.organizationProfileDocumentId
        : null,
    );
    if (!includeOrganizationProfileDocument) {
      expect(requestBody.initialOrganizationProfileDocument).toBeUndefined();
      expect(body.organizationProfileDocument).toBeUndefined();
      expect(body.organizationProfileDocumentId).toBeUndefined();
    }

    // Built-in grants are derived from the organization row.
    const builtinGrants = (
      await listOrganizationContainerGrantRows({
        executor: db,
        organizationId: body.organizationId,
      })
    )
      .filter((row) => row.isBuiltin)
      .map((row) => ({
        accessLevel: row.accessLevel,
        containerId: row.containerId,
        organizationId: body.organizationId,
        subjectId: row.subjectId,
        subjectType: row.subjectType,
      }));

    // The personal root and independent metadata root retain reserved grants.
    expect(builtinGrants).toContainEqual({
      accessLevel: "admin",
      containerId: body.rootContainerId,
      organizationId: body.organizationId,
      subjectId: requestBody.initialAdminGroup.groupId,
      subjectType: "group",
    });
    expect(builtinGrants).toContainEqual({
      accessLevel: "read",
      containerId: body.organizationMetadataContainerId,
      organizationId: body.organizationId,
      subjectId: requestBody.initialMemberGroup.groupId,
      subjectType: "group",
    });
    expect(builtinGrants).toContainEqual({
      accessLevel: "admin",
      containerId: body.organizationMetadataContainerId,
      organizationId: body.organizationId,
      subjectId: requestBody.initialAdminGroup.groupId,
      subjectType: "group",
    });

    const readModel = OrganizationReadModelSnapshotSchema.parse(body.readModel);
    expect(readModel.organizationId).toBe(body.organizationId);
    expect(await readOrganizationReadModelCursor(db, body.organizationId)).toBe(
      readModel.nextCursor,
    );
    expect(readModel.lanes.directory.profileDocumentId).toBe(
      includeOrganizationProfileDocument
        ? body.organizationProfileDocumentId
        : null,
    );
    expect(readModel.lanes.organizationPolicy.currentState.version).toBe(1);
    expect(readModel.lanes.groups.memberGroupId).toBe(
      requestBody.initialMemberGroup.groupId,
    );
    expect(readModel.lanes.groups.groups.map((g) => g.groupId)).toEqual([
      requestBody.initialAdminGroup.groupId,
    ]);
    expect(builtinGrants).toHaveLength(3);
  },
);

test("POST /auth/register rejects a profile-less request that omits the metadata root", async () => {
  const { body: requestBody, fingerprint } = await buildRegistrationRequest();
  fingerprints.push(fingerprint);
  Reflect.deleteProperty(requestBody, "initialOrganizationMetadataContainer");
  await expectRegistrationRejected(requestBody, 400, {
    error: "Invalid request",
  });
  expect(
    await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.fingerprint, fingerprint)),
  ).toEqual([]);
});

test("POST /auth/register binds the required metadata root to the organization's reserved slot", async () => {
  const { body: requestBody, fingerprint } = await buildRegistrationRequest();
  fingerprints.push(fingerprint);
  requestBody.initialOrganizationMetadataContainer.systemSlot =
    await deriveOrganizationMetadataContainerSystemSlot({
      organizationId: crypto.randomUUID(),
    });
  await expectRegistrationRejected(requestBody, 400, {
    error: "Initial organization metadata container has the wrong system slot",
  });
});
