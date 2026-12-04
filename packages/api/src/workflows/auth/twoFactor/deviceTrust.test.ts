import { expect, test } from "bun:test";
import {
  type DeviceTrustStore,
  issueTwoFactorDeviceToken,
  isTrustedTwoFactorDevice,
} from "./deviceTrust";

test("issueTwoFactorDeviceToken uses a 60s TTL and atomic single-use consumption when singleUse is true", async () => {
  const entries = new Map<
    string,
    { ttlSeconds?: number | undefined; value: string }
  >();
  const store: DeviceTrustStore = {
    get: async (key) => entries.get(key)?.value ?? null,
    getdel: async (key) => {
      const existing = entries.get(key)?.value ?? null;
      entries.delete(key);
      return existing;
    },
    set: async (key, value, ttlSeconds) => {
      entries.set(key, { ttlSeconds, value });
    },
  };
  const enabledAt = new Date("2026-12-04T00:00:00.000Z");
  const singleUseToken = await issueTwoFactorDeviceToken(store, {
    enabledAt,
    singleUse: true,
    userId: "user-1",
  });
  const rememberedToken = await issueTwoFactorDeviceToken(store, {
    enabledAt,
    singleUse: false,
    userId: "user-1",
  });

  const ttls = [...entries.values()]
    .map((entry) => entry.ttlSeconds)
    .sort((a, b) => (a ?? 0) - (b ?? 0));
  expect(ttls).toEqual([60, 30 * 24 * 60 * 60]);

  expect(
    await isTrustedTwoFactorDevice(store, {
      enabledAt,
      token: singleUseToken,
      userId: "user-1",
    }),
  ).toBe(true);
  expect(
    await isTrustedTwoFactorDevice(store, {
      enabledAt,
      token: singleUseToken,
      userId: "user-1",
    }),
  ).toBe(false);

  // Regular remembered token stays reusable.
  expect(
    await isTrustedTwoFactorDevice(store, {
      enabledAt,
      token: rememberedToken,
      userId: "user-1",
    }),
  ).toBe(true);
  expect(
    await isTrustedTwoFactorDevice(store, {
      enabledAt,
      token: rememberedToken,
      userId: "user-1",
    }),
  ).toBe(true);
});
