import { expect, test } from "bun:test";
import { isRustCrossTabMessage } from "./coLocatedRustCrossTabMessages";

test("a refusal from another tab says whether the engine was lost, or nothing", () => {
  const refusal = {
    error: "The engine stopped.",
    ok: false,
    requestId: "request-1",
    targetId: "tab-1",
    type: "reply",
  };
  expect(isRustCrossTabMessage(refusal)).toBe(true);
  expect(isRustCrossTabMessage({ ...refusal, isEngineLost: true })).toBe(true);
  expect(isRustCrossTabMessage({ ...refusal, isEngineLost: "yes" })).toBe(
    false,
  );
});

test("forwarded getDeviceEnrollment accepts an empty userId but rejects a missing userId", () => {
  const base = {
    requestId: "req-1",
    senderId: "tab-2",
    type: "command",
  };
  expect(
    isRustCrossTabMessage({
      ...base,
      command: {
        identityTrustDomain: "https://api.test",
        method: "getDeviceEnrollment",
        userId: "",
      },
    }),
  ).toBe(true);
  expect(
    isRustCrossTabMessage({
      ...base,
      command: {
        identityTrustDomain: "https://api.test",
        method: "getDeviceEnrollment",
      },
    }),
  ).toBe(false);
});
