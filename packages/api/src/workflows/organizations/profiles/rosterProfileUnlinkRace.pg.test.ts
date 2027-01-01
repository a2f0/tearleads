import { organizationRosterEntries } from "@tearleads/api-shared/schema";
import {
  ownerRosterEntryFilter,
  rosterProfileRaceTarget,
} from "../../../../test/helpers/organizations/profilePurgeRace";
import { defineProfileUnlinkRaceTests } from "../../../../test/helpers/organizations/profileUnlinkRace";

defineProfileUnlinkRaceTests({
  bindBehindLinkTestName:
    "a link that owns the document lock makes a racing roster bind fail",
  expectedMessage:
    "Bound roster profile documents must remain exclusively in the roster profile container",
  linkBehindBindTestName:
    "a roster bind that owns the organization lock makes a racing link fail",
  lockBindingRow: (tx, fixture) =>
    tx
      .select({ id: organizationRosterEntries.id })
      .from(organizationRosterEntries)
      .where(ownerRosterEntryFilter(fixture))
      .for("update"),
  queryFragment: "organization_roster_entries",
  target: rosterProfileRaceTarget,
});
