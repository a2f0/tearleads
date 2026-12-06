import { expect, test } from "bun:test";
import { ML_DSA87_SIGNATURE_BYTES } from "../../util";
import { isTwoFactorEnableRequest, isTwoFactorSetupRequest } from "./twoFactor";

const VALID_SIGNATURE = Buffer.from(
  new Uint8Array(ML_DSA87_SIGNATURE_BYTES),
).toString("base64");
const VALID_CHALLENGE = "a".repeat(64);

test("TwoFactorSetupRequestSchema requires a canonical ML-DSA-87 base64 signature", () => {
  expect(isTwoFactorSetupRequest({ rootSignature: VALID_SIGNATURE })).toBe(
    true,
  );
  expect(isTwoFactorSetupRequest({})).toBe(false);
  expect(isTwoFactorSetupRequest({ rootSignature: "" })).toBe(false);
  expect(
    isTwoFactorSetupRequest({
      rootSignature: Buffer.from(
        new Uint8Array(ML_DSA87_SIGNATURE_BYTES - 1),
      ).toString("base64"),
    }),
  ).toBe(false);
  // Non-canonical base64 (whitespace or altered trailing padding bits) fails.
  expect(
    isTwoFactorSetupRequest({ rootSignature: ` ${VALID_SIGNATURE}` }),
  ).toBe(false);
  expect(
    isTwoFactorSetupRequest({
      rootSignature: `${VALID_SIGNATURE.slice(0, -1)}B`,
    }),
  ).toBe(false);
});

test("TwoFactorEnableRequestSchema validates code, rootSignature, and setupChallenge", () => {
  const valid = {
    code: "123456",
    rememberDevice: false,
    rootSignature: VALID_SIGNATURE,
    setupChallenge: VALID_CHALLENGE,
  };
  expect(isTwoFactorEnableRequest(valid)).toBe(true);
  expect(isTwoFactorEnableRequest({ ...valid, rootSignature: "short" })).toBe(
    false,
  );
  expect(isTwoFactorEnableRequest({ ...valid, setupChallenge: "short" })).toBe(
    false,
  );
  expect(
    isTwoFactorEnableRequest({ ...valid, setupChallenge: "A".repeat(64) }),
  ).toBe(false);
});
