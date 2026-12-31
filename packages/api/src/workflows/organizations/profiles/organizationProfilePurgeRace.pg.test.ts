import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import { containers, organizations } from "@tearleads/api-shared/schema";
import { deriveOrganizationMetadataContainerSystemSlot } from "@tearleads/crypto";
import { eq } from "drizzle-orm";
import {
  bindBehindPurge,
  createProfilePurgeRaceFixture,
  expectProfileDocumentKept,
  purgeBehindBinding,
} from "../../../../test/helpers/organizations/profilePurgeRace";
import { runUpdateOrganizationProfileWorkflow } from "./profileMutation";

// The organization profile twin of rosterProfilePurgeRace.
function createRaceFixture() {
  return createProfilePurgeRaceFixture(
    async ({ organizationId, rootContainerId }) => {
      const metadataSlot = await deriveOrganizationMetadataContainerSystemSlot({
        organizationId,
      });
      // The fixture root stands in for the organization metadata container;
      // the registered one moves to an unused slot, since each slot is unique.
      await db
        .update(containers)
        .set({ systemSlot: `retired-${metadataSlot}` })
        .where(eq(containers.systemSlot, metadataSlot));
      await db
        .update(containers)
        .set({ systemSlot: metadataSlot })
        .where(eq(containers.id, rootContainerId));
    },
  );
}

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "a profile binding that owns the organization lock makes a racing purge fail",
  async () => {
    const fixture = await createRaceFixture();
    const purgeResult = await purgeBehindBinding(fixture, (tx) =>
      tx
        .update(organizations)
        .set({ profileDocumentId: fixture.profile.id })
        .where(eq(organizations.id, fixture.organizationId)),
    );
    expect(purgeResult).toMatchObject({
      error: {
        message: "Bound organization profile documents cannot be purged",
        status: 409,
      },
      kind: "rejected",
    });
    await expectProfileDocumentKept(fixture);
  },
  30_000,
);

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "a purge that owns the organization lock makes a racing profile bind fail",
  async () => {
    const fixture = await createRaceFixture();
    const { bindResult, purgeResult } = await bindBehindPurge(fixture, () =>
      runUpdateOrganizationProfileWorkflow(
        db,
        fixture.organizationId,
        fixture.owner.userId,
        { profileDocumentId: fixture.profile.id },
      ),
    );
    expect(purgeResult.response.documentId).toBe(fixture.profile.id);
    expect(bindResult).toMatchObject({
      error: { status: 400 },
      kind: "rejected",
    });
    const [organization] = await db
      .select({ profileDocumentId: organizations.profileDocumentId })
      .from(organizations)
      .where(eq(organizations.id, fixture.organizationId));
    expect(organization?.profileDocumentId).toBeNull();
  },
  30_000,
);
