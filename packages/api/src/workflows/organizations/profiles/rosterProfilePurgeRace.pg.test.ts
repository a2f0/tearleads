import { organizationRosterEntries } from "@tearleads/api-shared/schema";
import { defineProfilePurgeRaceTests } from "../../../../test/helpers/organizations/profilePurgeRace";
import {
  ownerRosterEntryFilter,
  rosterProfileRaceTarget,
} from "../../../../test/helpers/organizations/profileRace";

defineProfilePurgeRaceTests({
  bindBehindPurgeTestName:
    "a purge that owns the organization lock makes a racing roster bind fail",
  bindInTx: (tx, fixture) =>
    tx
      .update(organizationRosterEntries)
      .set({ profileDocumentId: fixture.profile.id })
      .where(ownerRosterEntryFilter(fixture)),
  expectedMessage: "Bound roster profile documents cannot be purged",
  purgeBehindBindTestName:
    "a roster binding that owns the organization lock makes a racing purge fail",
  target: rosterProfileRaceTarget,
});
