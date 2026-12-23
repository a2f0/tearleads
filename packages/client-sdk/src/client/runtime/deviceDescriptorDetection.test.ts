import { afterEach, expect, jest, test } from "bun:test";
import { detectSealableDescriptor } from "./deviceDescriptorDetection";

afterEach(() => {
  jest.useRealTimers();
});

for (const [name, detect] of [
  ["answers", async () => ({ os: null, platform: "web" }) as const],
  ["fails", () => Promise.reject(new Error("no answer"))],
] as const) {
  test(`no timer is left once the host ${name}`, async () => {
    jest.useFakeTimers();
    await detectSealableDescriptor(detect, () => {});
    expect(jest.getTimerCount()).toBe(0);
  });
}
