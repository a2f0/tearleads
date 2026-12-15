import { describe, expect, test } from "bun:test";
import { findForbiddenOssTerms } from "./checkOssBilling";

describe("findForbiddenOssTerms", () => {
  test("returns empty for clean OSS binary payloads", () => {
    const clean = new TextEncoder().encode(
      "tearleads.engine.v1.EngineSystemService/GetVersion\0sync_ok\0",
    );
    expect(findForbiddenOssTerms(clean)).toEqual([]);
  });

  test("flags stripe, revenuecat, and billing strings case-insensitively", () => {
    const dirty = new TextEncoder().encode(
      "ok_prefix\0createStripeCheckout\0RevenueCatWebhook\0billing_paused\0",
    );
    const matches = findForbiddenOssTerms(dirty);
    expect(matches.map((m) => m.snippet)).toEqual([
      "createStripeCheckout",
      "RevenueCatWebhook",
      "billing_paused",
    ]);
  });
});
