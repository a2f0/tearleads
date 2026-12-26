import { describe, expect, test } from "bun:test";
import { hasValidWorkflowMethodPayload } from "./coLocatedRustEngineWorkflowValidators";

function makeValidOpenIdentityPayload(
  overrides?: Partial<Record<string, unknown>>,
): Record<string, unknown> {
  return {
    keyPairs: {
      encapsulationPublicKey: new Uint8Array([1, 2, 3]),
      encapsulationSecretKey: new Uint8Array([4, 5, 6]),
      signingPublicKey: new Uint8Array([7, 8, 9]),
      signingSecretKey: new Uint8Array([10, 11, 12]),
      ...overrides,
    },
    method: "openIdentity",
  };
}

describe("coLocatedRustEngineWorkflowValidators openIdentity and closeIdentity", () => {
  test("accepts bounded Uint8Array key pairs and closeIdentity", () => {
    expect(
      hasValidWorkflowMethodPayload(
        makeValidOpenIdentityPayload(),
        "openIdentity",
      ),
    ).toBe(true);
    expect(
      hasValidWorkflowMethodPayload(
        makeValidOpenIdentityPayload({
          signingSecretKey: new Uint8Array(8 * 1024),
        }),
        "openIdentity",
      ),
    ).toBe(true);
    expect(
      hasValidWorkflowMethodPayload(
        { method: "closeIdentity" },
        "closeIdentity",
      ),
    ).toBe(true);
  });

  test("rejects missing, empty, oversized, and non-Uint8Array key fields", () => {
    const keyFields = [
      "signingPublicKey",
      "signingSecretKey",
      "encapsulationPublicKey",
      "encapsulationSecretKey",
    ] as const;

    expect(
      hasValidWorkflowMethodPayload({ method: "openIdentity" }, "openIdentity"),
    ).toBe(false);
    expect(
      hasValidWorkflowMethodPayload(
        { keyPairs: null, method: "openIdentity" },
        "openIdentity",
      ),
    ).toBe(false);

    for (const field of keyFields) {
      for (const invalidValue of [
        undefined,
        null,
        "base64-not-bytes",
        [1, 2, 3],
        new Uint8Array(0),
        new Uint8Array(8 * 1024 + 1),
      ]) {
        expect(
          hasValidWorkflowMethodPayload(
            makeValidOpenIdentityPayload({ [field]: invalidValue }),
            "openIdentity",
          ),
        ).toBe(false);
      }
    }
  });
});
