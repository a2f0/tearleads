import { expect, test } from "bun:test";
import { normalizeContainerAccessEventBody } from "./containerAccessBodies";
import { groupHead, userHead } from "./containerAccessVectors.testFixtures";

// P18 (#2903): the organization directory keeps its key across writes, and a
// rotation back to an old key is accepted, only because nothing encrypts to
// an organization principal's key. A container grant naming an organization
// would change that; restore rotation-on-write or a no-reuse rule first.
test("a container grant cannot name an organization principal", () => {
  const grantTo = (subjectType: string, heads: object) =>
    normalizeContainerAccessEventBody({
      eventType: "container.grant",
      containerKeyEpochId: null,
      containerKeyPublicKey: null,
      grant: { accessLevel: "read", subjectId: "subject", subjectType },
      referencedPrincipalHead: null,
      referencedUserDeviceHead: null,
      ...heads,
    });
  // Each subject is cited as its kind is, so only the kind can be at fault.
  const group = groupHead("subject");
  expect(() =>
    grantTo("group", { referencedPrincipalHead: group }),
  ).not.toThrow();
  expect(() =>
    grantTo("user", { referencedUserDeviceHead: userHead("subject") }),
  ).not.toThrow();
  expect(() =>
    grantTo("organization", {
      referencedPrincipalHead: { ...group, principalType: "organization" },
    }),
  ).toThrow("container direct grant.subjectType is unsupported");
});
