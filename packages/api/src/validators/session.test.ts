import { expect, test } from "bun:test";
import { isSessionData } from "./session";

const validSession = {
  createdAt: 0,
  deviceId: null,
  fingerprint: "b".repeat(64),
  id: "a".repeat(64),
  ipAddresses: ["127.0.0.1"],
  lastActiveAt: Number.MAX_SAFE_INTEGER,
  lastActiveIp: null,
  twoFactorRequiredOrganizationIds: [],
  twoFactorVerified: false,
  userId: "12345678-1234-4123-8123-123456789abc",
};

test("accepts complete plain session data and ignores extra fields", () => {
  expect(isSessionData(validSession)).toBe(true);
  expect(isSessionData({ ...validSession, extra: "ignored" })).toBe(true);
  expect(isSessionData({ ...validSession, lastActiveIp: "203.0.113.1" })).toBe(
    true,
  );
});

test("rejects malformed session fields and non-plain objects", () => {
  const { deviceId: _omittedDeviceId, ...sessionWithoutDeviceId } =
    validSession;
  const invalidValues: unknown[] = [
    null,
    [],
    Object.assign(new (class Session {})(), validSession),
    sessionWithoutDeviceId,
    { ...validSession, deviceId: "not-a-uuid" },
    { ...validSession, id: "A".repeat(64) },
    { ...validSession, userId: "12345678-1234-1123-8123-123456789abc" },
    { ...validSession, fingerprint: "B".repeat(64) },
    { ...validSession, createdAt: -1 },
    { ...validSession, createdAt: 0.5 },
    { ...validSession, lastActiveAt: Number.MAX_SAFE_INTEGER + 1 },
    { ...validSession, ipAddresses: [""] },
    { ...validSession, lastActiveIp: "" },
  ];

  for (const value of invalidValues) {
    expect(isSessionData(value)).toBe(false);
  }
});
