import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  KeyingVerificationCode as CoreCode,
  KeyingErrorKind,
  type KeyingRefusal,
  type SignatureObligation,
} from "@tearleads/core";
import { pqcClient } from "../../primitives/pqcClient";
import { generateSigningKeyPair } from "../../signing/generateKeyPair";
import { sign } from "../../signing/sign";
import { verifyHistorySignature } from "../../signing/verifiedHistorySignature";
import {
  digestHex,
  type KeyingOutcome,
  recordArtifactBound,
  settleKeyingOutcome,
} from "./coreKeying";
import { KeyingVerificationError } from "./verificationError";

afterEach(() => {
  mock.restore();
  verifyHistorySignature.clear();
});

const signer = generateSigningKeyPair(new Uint8Array(32).fill(7));
const text = new TextEncoder();

function refusal(code: CoreCode, message: string): KeyingRefusal {
  return {
    $typeName: "tearleads.core.v1.KeyingRefusal",
    kind: KeyingErrorKind.VERIFICATION,
    code,
    policyCode: 0,
    message,
  };
}

/** An obligation over `message`, signed by the signer unless `forged`. */
function obligation(message: string, forged = false): SignatureObligation {
  const bytes = text.encode(message);
  const signature = sign(bytes, signer.signingPrivateKey);
  return {
    $typeName: "tearleads.core.v1.SignatureObligation",
    signature,
    message: forged ? text.encode(`${message} (altered)`) : bytes,
    publicKey: signer.signingPublicKey,
    failure: refusal(
      CoreCode.SIGNATURE_MISMATCH,
      `${message} signature does not verify`,
    ),
  };
}

const value: KeyingOutcome<string> = { case: "value", value: "accepted" };
const refused: KeyingOutcome<string> = {
  case: "refusal",
  value: refusal(CoreCode.EQUIVOCATION, "checkpoint moved"),
};

async function thrownBy(operation: () => Promise<unknown>): Promise<unknown> {
  try {
    await operation();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
}

function expectRefusal(error: unknown, code: string, message: string): void {
  expect(error).toBeInstanceOf(KeyingVerificationError);
  if (error instanceof KeyingVerificationError) {
    expect([error.code, error.message]).toEqual([code, message]);
  }
}

function expectFault(error: unknown): void {
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(KeyingVerificationError);
}

describe("settleKeyingOutcome", () => {
  test("returns the value of an answer with nothing to check", async () => {
    expect(await settleKeyingOutcome([], value)).toBe("accepted");
  });

  test("returns the value once every signature verifies", async () => {
    const obligations = [obligation("first"), obligation("second")];
    expect(await settleKeyingOutcome(obligations, value)).toBe("accepted");
  });

  test("throws the answer's refusal when there is no value", async () => {
    for (const obligations of [[], [obligation("first")]]) {
      expectRefusal(
        await thrownBy(() => settleKeyingOutcome(obligations, refused)),
        "equivocation",
        "checkpoint moved",
      );
    }
  });

  test("never returns a value while a signature does not verify", async () => {
    const forged = obligation("second", true);
    for (const obligations of [
      [forged],
      [obligation("first"), forged],
      [forged, obligation("third")],
      [obligation("first"), forged, obligation("third")],
    ]) {
      expectRefusal(
        await thrownBy(() => settleKeyingOutcome(obligations, value)),
        "signature_mismatch",
        "second signature does not verify",
      );
    }
  });

  test("a signature that does not verify decides before the answer's refusal", async () => {
    expectRefusal(
      await thrownBy(() =>
        settleKeyingOutcome([obligation("first", true)], refused),
      ),
      "signature_mismatch",
      "first signature does not verify",
    );
  });

  test("the first signature that does not verify decides", async () => {
    const obligations = [
      obligation("first"),
      obligation("second", true),
      obligation("third", true),
    ];
    expectRefusal(
      await thrownBy(() => settleKeyingOutcome(obligations, value)),
      "signature_mismatch",
      "second signature does not verify",
    );
  });

  test("checks each signature once, in order, and none past a refused one", async () => {
    const obligations = [
      obligation("first"),
      obligation("second"),
      obligation("third", true),
      obligation("fourth"),
    ];
    const verify = spyOn(pqcClient, "mlDsa87Verify");
    await thrownBy(() => settleKeyingOutcome(obligations, value));
    const checked = verify.mock.calls.map(([request]) =>
      new TextDecoder().decode(request?.message),
    );
    expect(checked).toEqual(["first", "second", "third (altered)"]);
  });

  test("a signature or key of the wrong length does not verify", async () => {
    const short = { ...obligation("first"), signature: new Uint8Array(10) };
    const keyless = { ...obligation("first"), publicKey: new Uint8Array(0) };
    for (const malformed of [short, keyless]) {
      expectRefusal(
        await thrownBy(() => settleKeyingOutcome([malformed], value)),
        "signature_mismatch",
        "first signature does not verify",
      );
    }
  });

  test("takes a count of verified signatures only if it is one", async () => {
    const obligations = [obligation("first"), obligation("second")];
    for (const count of [-1, 0.5, 3, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectFault(
        await thrownBy(() =>
          settleKeyingOutcome(obligations, value, () => count),
        ),
      );
    }
    // Every count that is one is believed: the discharge is the authority.
    expect(await settleKeyingOutcome(obligations, value, () => 2)).toBe(
      "accepted",
    );
    for (const count of [0, 1]) {
      expectRefusal(
        await thrownBy(() =>
          settleKeyingOutcome(obligations, value, async () => count),
        ),
        "signature_mismatch",
        `${count === 0 ? "first" : "second"} signature does not verify`,
      );
    }
  });

  test("an obligation with no refusal the core could mean is a fault", async () => {
    const unnamed = { ...obligation("first", true) };
    Reflect.deleteProperty(unnamed, "failure");
    const unknown = {
      ...obligation("first", true),
      failure: refusal(CoreCode.UNSPECIFIED, "no code"),
    };
    for (const malformed of [unnamed, unknown]) {
      expectFault(
        await thrownBy(() => settleKeyingOutcome([malformed], value)),
      );
    }
  });

  test("an answer that is neither a value nor a refusal is a fault", async () => {
    const empty: KeyingOutcome<string> = { case: undefined };
    for (const obligations of [[], [obligation("first")]]) {
      expectFault(
        await thrownBy(() => settleKeyingOutcome(obligations, empty)),
      );
    }
  });

  test("discharges through the remembering, batching signature check", async () => {
    const obligations = [obligation("first"), obligation("second")];
    const batch = spyOn(pqcClient, "mlDsa87VerifyBatch");
    const discharge = verifyHistorySignature.acceptedPrefixLength;
    expect(await settleKeyingOutcome(obligations, value, discharge)).toBe(
      "accepted",
    );
    expect(batch).toHaveBeenCalledTimes(1);
    // Remembered: the same obligations cost no mathematics again.
    await settleKeyingOutcome(obligations, value, discharge);
    expect(batch).toHaveBeenCalledTimes(1);
    expectRefusal(
      await thrownBy(() =>
        settleKeyingOutcome(
          [...obligations, obligation("third", true)],
          value,
          discharge,
        ),
      ),
      "signature_mismatch",
      "third signature does not verify",
    );
  });
});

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
