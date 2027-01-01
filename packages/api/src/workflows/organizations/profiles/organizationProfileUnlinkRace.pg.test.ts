import { organizations } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import { organizationProfileRaceTarget } from "../../../../test/helpers/organizations/profilePurgeRace";
import { defineProfileUnlinkRaceTests } from "../../../../test/helpers/organizations/profileUnlinkRace";

// The organization profile twin of rosterProfileUnlinkRace: a pointer bind
// and a link that would move the bound document out of the metadata container
// serialize on the organization read-model head, so whichever commits second
// sees the first.
defineProfileUnlinkRaceTests({
  bindBehindLinkTestName:
    "a link that owns the document lock makes a racing profile bind fail",
  expectedMessage:
    "Bound organization profile documents must remain exclusively in the organization metadata container",
  linkBehindBindTestName:
    "a profile bind that owns the organization lock makes a racing link fail",
  // Stall the bind after it takes the organization lock, at its pointer write.
  lockBindingRow: (tx, fixture) =>
    tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, fixture.organizationId))
      .for("update"),
  queryFragment: "organizations",
  target: organizationProfileRaceTarget,
});
