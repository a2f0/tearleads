import { expect, mock, test } from "bun:test";
import {
  extractNewWindowOpenUrl,
  handleNewWindowOpen,
  isSafeExternalUrl,
} from "./externalLinks";

test("extractNewWindowOpenUrl parses plain strings, JSON details, and objects", () => {
  expect(extractNewWindowOpenUrl("https://billing.stripe.com/session")).toBe(
    "https://billing.stripe.com/session",
  );
  expect(
    extractNewWindowOpenUrl(
      JSON.stringify({ url: "https://checkout.stripe.com/c/pay/cs_1" }),
    ),
  ).toBe("https://checkout.stripe.com/c/pay/cs_1");
  expect(
    extractNewWindowOpenUrl({
      url: "https://apps.apple.com/account/subscriptions",
    }),
  ).toBe("https://apps.apple.com/account/subscriptions");
  expect(extractNewWindowOpenUrl("{invalid")).toBeNull();
  expect(extractNewWindowOpenUrl(null)).toBeNull();
});

test("handleNewWindowOpen opens only safe HTTPS external URLs", () => {
  const openExternal = mock(() => true);
  expect(
    handleNewWindowOpen(
      { data: { detail: { url: "https://checkout.stripe.com/pay/cs_1" } } },
      openExternal,
    ),
  ).toBe(true);
  expect(openExternal).toHaveBeenCalledWith(
    "https://checkout.stripe.com/pay/cs_1",
  );

  for (const unsafe of [
    "javascript:alert(1)",
    "http://checkout.stripe.com/pay",
    "https://user:pass@checkout.stripe.com/pay",
    "file:///etc/passwd",
  ]) {
    expect(isSafeExternalUrl(unsafe)).toBe(false);
    expect(
      handleNewWindowOpen({ data: { detail: unsafe } }, openExternal),
    ).toBe(false);
  }
  expect(openExternal).toHaveBeenCalledTimes(1);
});
