import { afterEach, expect, test } from "bun:test";
import { cleanup, renderHook } from "@testing-library/react";
import { makeGrant } from "./grantFixtures.testUtils";
import { useNamedGrants } from "./namedGrants";

afterEach(cleanup);

test("every shown grant gets the profile name of its person", () => {
  const person = makeGrant();
  const nameless = makeGrant({ subjectId: "user-eve", userId: "user-eve" });
  // The id of a group is never looked up among the people.
  const group = makeGrant({ subjectId: "user-bob", subjectType: "group" });
  const { result } = renderHook(() =>
    useNamedGrants({
      grants: {
        grants: [person, nameless, group],
        organizationId: "org-1",
      },
      profileDisplayNamesByUserId: new Map([["user-bob", "Bob"]]),
      selectedGrant: person,
      userDetail: null,
    }),
  );
  const { grants, selectedGrant, userDetail } = result.current;
  expect(grants?.grants.map((grant) => grant.personName)).toEqual([
    "Bob",
    null,
    null,
  ]);
  expect(selectedGrant?.personName).toBe("Bob");
  expect(userDetail).toBeNull();
});
