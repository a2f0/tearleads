import { expect, test } from "bun:test";
import { createCapacitorSubscriptionManagement } from "./capacitorSubscriptionManagement";

function setup(platform: string) {
  const nativeCalls: string[] = [];
  const openedUrls: string[] = [];
  return {
    manage: createCapacitorSubscriptionManagement({
      getPlatform: () => platform,
      openUrl: (url) => openedUrls.push(url),
      showNative: () => {
        nativeCalls.push("show");
        return Promise.resolve();
      },
    }),
    nativeCalls,
    openedUrls,
  };
}

async function expectManagementOutcome(
  platform: string,
  url: string,
  expected: "native-closed" | "external-opened",
) {
  const fixture = setup(platform);
  expect(await fixture.manage(url)).toBe(expected);
  expect(fixture.nativeCalls).toEqual(
    expected === "native-closed" ? ["show"] : [],
  );
  expect(fixture.openedUrls).toEqual(
    expected === "external-opened" ? [url] : [],
  );
}

test.each([
  [
    "uses StoreKit for Apple subscription management on iOS",
    "ios",
    "https://apps.apple.com/account/subscriptions",
    "native-closed",
  ],
  [
    "uses StoreKit when Apple's management URL has a trailing slash",
    "ios",
    "https://apps.apple.com/account/subscriptions/",
    "native-closed",
  ],
  [
    "uses StoreKit for Apple's locale-prefixed management URL",
    "ios",
    "https://apps.apple.com/us/account/subscriptions",
    "native-closed",
  ],
  [
    "keeps non-Apple provider links manageable from iOS",
    "ios",
    "https://play.google.com/store/account/subscriptions",
    "external-opened",
  ],
  [
    "keeps the provider URL behavior on other platforms",
    "android",
    "https://apps.apple.com/account/subscriptions",
    "external-opened",
  ],
] as const)("%s", async (_name, platform, url, expected) => {
  await expectManagementOutcome(platform, url, expected);
});

test("handles long slash runs in subscription management URLs", async () => {
  const fixture = setup("ios");
  const slashes = "/".repeat(100_000);
  const appleUrl = "https://apps.apple.com/account/subscriptions";
  const externalUrl = `${appleUrl}${slashes}x`;

  expect(await fixture.manage(`${appleUrl}${slashes}`)).toBe("native-closed");
  expect(await fixture.manage(externalUrl)).toBe("external-opened");
  expect(fixture.nativeCalls).toEqual(["show"]);
  expect(fixture.openedUrls).toEqual([externalUrl]);
}, 1_000);

test("rejects malformed and non-HTTPS provider URLs without invoking StoreKit or opening them", async () => {
  const fixture = setup("ios");

  for (const unsafe of [
    "not-a-url",
    "javascript:alert(1)",
    "http://apps.apple.com/account/subscriptions",
    "https://user:pass@apps.apple.com/account/subscriptions",
    "tel:+15551234567",
  ]) {
    await expect(fixture.manage(unsafe)).rejects.toThrow(
      "Invalid subscription management URL",
    );
  }
  expect(fixture.nativeCalls).toEqual([]);
  expect(fixture.openedUrls).toEqual([]);
});
