import { expect, test } from "bun:test";
import { demoPersonalOrganization } from "./demoPersonalOrganization";

type Runtime = Parameters<typeof demoPersonalOrganization>[0];

const AUTH = {
  defaultOrganizationId: "personal-org",
  organizationId: "personal-org",
  userId: "user-1",
};
const CRYPTO = {
  encapsulationKeyPair: {},
  signingFingerprint: "fp-1",
  signingKeyPair: {},
};

function personal(changes: {
  readonly auth?: object;
  readonly crypto?: object;
}) {
  return demoPersonalOrganization({
    auth: { ...AUTH, ...changes.auth },
    crypto: { ...CRYPTO, ...changes.crypto },
  } as unknown as Runtime);
}

test("a pane with a user and its keys can write in its personal organization", () => {
  expect(personal({})).toEqual({
    canWrite: true,
    isPersonalOrganization: true,
  });
  expect(personal({ auth: { organizationId: "custom-org" } })).toEqual({
    canWrite: true,
    isPersonalOrganization: false,
  });
});

test.each([
  { auth: { userId: null } },
  { crypto: { signingFingerprint: null } },
  { crypto: { signingKeyPair: null } },
  { crypto: { encapsulationKeyPair: null } },
])("it cannot write without %p", (missing) => {
  expect(personal(missing)).toEqual({
    canWrite: false,
    isPersonalOrganization: true,
  });
});

test("no organization is not the personal one", () => {
  const none = { defaultOrganizationId: null, organizationId: null };
  expect(personal({ auth: none })).toEqual({
    canWrite: false,
    isPersonalOrganization: false,
  });
});
