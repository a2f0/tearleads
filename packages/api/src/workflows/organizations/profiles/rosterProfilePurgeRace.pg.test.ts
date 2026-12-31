import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import {
  containers,
  organizationRosterEntries,
} from "@tearleads/api-shared/schema";
import { deriveOrganizationRosterProfileContainerSystemSlot } from "@tearleads/crypto";
import { and, eq } from "drizzle-orm";
import {
  bindBehindPurge,
  createProfilePurgeRaceFixture,
  expectProfileDocumentKept,
  purgeBehindBinding,
} from "../../../../test/helpers/organizations/profilePurgeRace";
import { runUpdateOrganizationRosterEntryWorkflow } from "../rosterMutation";

function createRaceFixture() {
  return createProfilePurgeRaceFixture(
    async ({ organizationId, rootContainerId }) => {
      await db
        .update(containers)
        .set({
          systemSlot: await deriveOrganizationRosterProfileContainerSystemSlot({
            organizationId,
          }),
        })
        .where(eq(containers.id, rootContainerId));
    },
  );
}

type RaceFixture = Awaited<ReturnType<typeof createRaceFixture>>;

function ownerRosterEntry(fixture: RaceFixture) {
  return and(
    eq(organizationRosterEntries.organizationId, fixture.organizationId),
    eq(organizationRosterEntries.userId, fixture.owner.userId),
  );
}

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "a roster binding that owns the organization lock makes a racing purge fail",
  async () => {
    const fixture = await createRaceFixture();
    const purgeResult = await purgeBehindBinding(fixture, (tx) =>
      tx
        .update(organizationRosterEntries)
        .set({ profileDocumentId: fixture.profile.id })
        .where(ownerRosterEntry(fixture)),
    );
    expect(purgeResult).toMatchObject({
      error: {
        message: "Bound roster profile documents cannot be purged",
        status: 409,
      },
      kind: "rejected",
    });
    await expectProfileDocumentKept(fixture);
  },
  30_000,
);

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "a purge that owns the organization lock makes a racing roster bind fail",
  async () => {
    const fixture = await createRaceFixture();
    const { bindResult, purgeResult } = await bindBehindPurge(fixture, () =>
      runUpdateOrganizationRosterEntryWorkflow(
        db,
        fixture.organizationId,
        fixture.owner.userId,
        fixture.owner.userId,
        { profileDocumentId: fixture.profile.id },
      ),
    );
    expect(purgeResult.response.documentId).toBe(fixture.profile.id);
    expect(bindResult).toMatchObject({
      error: { status: 400 },
      kind: "rejected",
    });
    const [bindingRow] = await db
      .select({
        profileDocumentId: organizationRosterEntries.profileDocumentId,
      })
      .from(organizationRosterEntries)
      .where(ownerRosterEntry(fixture));
    expect(bindingRow?.profileDocumentId).toBeNull();
  },
  30_000,
);
