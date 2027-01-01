import { organizations } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import { defineProfilePurgeRaceTests } from "../../../../test/helpers/organizations/profilePurgeRace";
import { organizationProfileRaceTarget } from "../../../../test/helpers/organizations/profileRace";

// The organization profile twin of rosterProfilePurgeRace.
defineProfilePurgeRaceTests({
  bindBehindPurgeTestName:
    "a purge that owns the organization lock makes a racing profile bind fail",
  bindInTx: (tx, fixture) =>
    tx
      .update(organizations)
      .set({ profileDocumentId: fixture.profile.id })
      .where(eq(organizations.id, fixture.organizationId)),
  expectedMessage: "Bound organization profile documents cannot be purged",
  purgeBehindBindTestName:
    "a profile binding that owns the organization lock makes a racing purge fail",
  target: organizationProfileRaceTarget,
});
