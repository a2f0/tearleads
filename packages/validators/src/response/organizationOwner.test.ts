import { expect, test } from "bun:test";
import { OrganizationDirectoryUserResponseSchema } from "./organization";

const user = {
  userId: "owner",
  createdAt: "2026-09-10T00:00:00.000Z",
  joinedAt: "2026-09-10T00:00:00.000Z",
  leaveRequest: null,
  updatedAt: "2026-09-10T00:00:00.000Z",
  disabledAt: null,
  disabledByUserId: null,
  twoFactorRequired: false,
  profileDocumentId: null,
  signingKeyFingerprint: "signing-fingerprint",
  encapsulationKeyFingerprint: "kem-fingerprint",
  isSelf: false,
  status: "active",
};

test("directory ownership requires an explicit boolean", () => {
  for (const isPersonalOrganizationOwner of [true, false]) {
    const result = OrganizationDirectoryUserResponseSchema.parse({
      ...user,
      isPersonalOrganizationOwner,
    });
    expect(result.isPersonalOrganizationOwner).toBe(
      isPersonalOrganizationOwner,
    );
  }
});

test("directory ownership rejects malformed flags", () => {
  for (const isPersonalOrganizationOwner of [
    "true",
    "false",
    0,
    1,
    null,
    undefined,
  ]) {
    expect(
      OrganizationDirectoryUserResponseSchema.safeParse({
        ...user,
        isPersonalOrganizationOwner,
      }).success,
    ).toBe(false);
  }
});

test("a directory row may name the user's newest key epoch", () => {
  const row = { ...user, isPersonalOrganizationOwner: false };
  const accepts = (value: object) =>
    OrganizationDirectoryUserResponseSchema.safeParse(value).success;
  expect(accepts(row)).toBe(true);
  expect(accepts({ ...row, userKeyEpoch: 2 })).toBe(true);
  for (const userKeyEpoch of [0, -1, 1.5, "2", null]) {
    expect(accepts({ ...row, userKeyEpoch })).toBe(false);
  }
});
