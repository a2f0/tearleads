import { describe, expect, test } from "bun:test";
import {
  KeyingVerificationCode as CoreCode,
  KeyingErrorKind,
  type KeyingRefusal,
} from "@tearleads/core";
import { digestHex, recordArtifactBound } from "./coreKeying";
import { KeyingVerificationError } from "./verificationError";

function refusal(code: CoreCode, message: string): KeyingRefusal {
  return {
    $typeName: "tearleads.core.v1.KeyingRefusal",
    kind: KeyingErrorKind.VERIFICATION,
    code,
    policyCode: 0,
    message,
  };
}

describe("digestHex", () => {
  test("spells a digest in lowercase hex", () => {
    const digest = new Uint8Array(32).map((_, index) => index * 8);
    expect(digestHex({ case: "digest", value: digest })).toBe(
      "0008101820283038404850586068707880889098a0a8b0b8c0c8d0d8e0e8f0f8",
    );
  });

  test("throws a refusal and never reads another answer as a digest", () => {
    expect(() =>
      digestHex({
        case: "refusal",
        value: refusal(CoreCode.INVALID_SHAPE, "not a domain"),
      }),
    ).toThrow(new KeyingVerificationError("invalid_shape", "not a domain"));
    expect(() => digestHex({ case: undefined })).toThrow(
      "@tearleads/core answered with neither a result nor a keying refusal",
    );
    for (const size of [0, 31, 33]) {
      expect(() =>
        digestHex({ case: "digest", value: new Uint8Array(size) }),
      ).toThrow("@tearleads/core answered with a digest of the wrong size");
    }
  });
});

test("a record artifact is bounded at what one request carried before", () => {
  const bound = recordArtifactBound("thing");
  expect(bound.maxLength).toBe(64 * 1024);
  expect(() => bound.refuseOversize()).toThrow(
    new KeyingVerificationError(
      "invalid_shape",
      "thing is larger than a keying request carries",
    ),
  );
});
