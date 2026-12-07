import { expect, test } from "bun:test";
import { KeyingVerificationCode as CoreCode } from "@tearleads/core";
import { canonicalClient } from "./canonicalClient";
import { throwCoreRefusal } from "./coreRefusal";
import {
  KEYING_VERIFICATION_CODES,
  KeyingVerificationError,
} from "./verificationError";

function thrownBy(operation: () => unknown): unknown {
  try {
    operation();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
}

/** A refusal as the core sends one, with whatever code the test needs. */
function refusalWith(code: number, message: string) {
  const { outcome } = canonicalClient.canonicalizeJson({ json: "[-0]" });
  if (outcome.case !== "refusal") throw new Error("expected a refusal");
  return { ...outcome.value, code, message };
}

test("every keying verification code has the core code of the same name", () => {
  const coreNames = Object.keys(CoreCode)
    .filter((name) => Number.isNaN(Number(name)) && name !== "UNSPECIFIED")
    .map((name) => name.toLowerCase());
  expect(coreNames).toEqual([...KEYING_VERIFICATION_CODES]);

  for (const code of KEYING_VERIFICATION_CODES) {
    const coreCode: unknown = Reflect.get(CoreCode, code.toUpperCase());
    if (typeof coreCode !== "number") throw new Error(`no core code ${code}`);
    const error = thrownBy(() =>
      throwCoreRefusal(refusalWith(coreCode, `refused as ${code}`)),
    );
    expect(error).toBeInstanceOf(KeyingVerificationError);
    if (!(error instanceof KeyingVerificationError)) continue;
    expect(error.code).toBe(code);
    expect(error.message).toBe(`refused as ${code}`);
  }
});

test("a refusal the core sends arrives with its code and message", () => {
  const { outcome } = canonicalClient.keyingDomainHash({
    domain: "tearleads.keying.made-up",
    json: "{}",
  });
  expect(outcome.case).toBe("refusal");
  const error = thrownBy(() =>
    throwCoreRefusal(outcome.case === "refusal" ? outcome.value : undefined),
  );
  expect(error).toBeInstanceOf(KeyingVerificationError);
  if (!(error instanceof KeyingVerificationError)) return;
  expect(error.code).toBe("invalid_domain");
  expect(error.message).toBe("keying hash domain is not one the core lists");
});

test("an answer that is neither a result nor a known refusal is a fault", () => {
  for (const refusal of [
    undefined,
    refusalWith(CoreCode.UNSPECIFIED, "no code"),
    refusalWith(99, "a code from a newer core"),
  ]) {
    const error = thrownBy(() => throwCoreRefusal(refusal));
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(KeyingVerificationError);
  }
});
