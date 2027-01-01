import { expect, test } from "bun:test";
import { KeyingVerificationError } from "@tearleads/crypto";
import { accepted, refused, verifyOperation } from "./verification";

function operation(ok: boolean) {
  return verifyOperation({
    id: "test.verify",
    group: "Test",
    label: "Verify a test artifact",
    iterationsPerSample: 3,
    subject: "test artifact",
    verify: async () => ({ ok }),
    acceptedByCore: () => ok,
  });
}

test("a verify operation records its metadata and runs on an accepted artifact", async () => {
  const spec = operation(true);

  expect(spec).toEqual({
    id: "test.verify",
    group: "Test",
    label: "Verify a test artifact",
    iterationsPerSample: 3,
    activeBackend: "rust-wasm",
    runActive: expect.any(Function),
    runRust: expect.any(Function),
  });
  await spec.runActive();
  await spec.runRust?.();
});

test("both arms of a verify operation throw when the artifact is refused", async () => {
  const spec = operation(false);

  await expect(Promise.try(spec.runActive)).rejects.toThrow(
    "test artifact refused",
  );
  expect(() => spec.runRust?.()).toThrow("test artifact refused");
});

test("accepted returns an honest value and rethrows a refusal", async () => {
  const error = new KeyingVerificationError("hash_mismatch", "wrong hash");

  expect(await accepted(Promise.resolve({ ok: true, value: 7 }))).toBe(7);
  expect(await refused(Promise.resolve({ ok: false }))).toBe(true);
  expect(await refused(Promise.resolve({ ok: true }))).toBe(false);
  await expect(accepted(Promise.resolve({ ok: false, error }))).rejects.toBe(
    error,
  );
});
