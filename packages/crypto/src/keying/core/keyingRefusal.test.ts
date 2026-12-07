import { expect, test } from "bun:test";
import {
  KeyingVerificationCode as CoreCode,
  KeyingErrorKind,
  type KeyingRefusal,
  PrincipalPolicyValidationCode,
} from "@tearleads/core";
import {
  PrincipalPolicyValidationError,
  type PrincipalPolicyValidationErrorCode,
} from "../../principalState/principalPolicyValidationError";
import { keyingRefusalToError } from "./coreRefusal";
import { documentKeyingClient } from "./documentKeyingClient";
import { principalKeyingClient } from "./principalKeyingClient";
import {
  KEYING_VERIFICATION_CODES,
  KeyingVerificationError,
} from "./verificationError";

/** Every code of `PrincipalPolicyValidationError`; the record is exhaustive. */
const POLICY_CODES = Object.keys({
  invalid_artifact: true,
  invalid_shape: true,
  missing_state: true,
  state_conflict: true,
  unauthorized_signer: true,
} satisfies Record<
  PrincipalPolicyValidationErrorCode,
  true
>) as PrincipalPolicyValidationErrorCode[];

function refusal(fields: Partial<KeyingRefusal>): KeyingRefusal {
  return {
    $typeName: "tearleads.core.v1.KeyingRefusal",
    kind: KeyingErrorKind.UNSPECIFIED,
    code: CoreCode.UNSPECIFIED,
    policyCode: PrincipalPolicyValidationCode.UNSPECIFIED,
    message: "refused",
    ...fields,
  };
}

/** The names of a generated enum, without its zero value, in lower case. */
function wireNames(wire: Record<string, string | number>): string[] {
  return Object.keys(wire)
    .filter((name) => Number.isNaN(Number(name)) && name !== "UNSPECIFIED")
    .map((name) => name.toLowerCase());
}

function isFault(error: Error): boolean {
  return (
    error.constructor === Error &&
    error.message.startsWith(
      "@tearleads/core answered with neither a result nor a keying refusal",
    )
  );
}

test("verification codes and wire codes name each other, both ways", () => {
  expect(wireNames(CoreCode)).toEqual([...KEYING_VERIFICATION_CODES]);
  // From this package's code to the wire's and back to the error.
  for (const code of KEYING_VERIFICATION_CODES) {
    const wire: unknown = Reflect.get(CoreCode, code.toUpperCase());
    if (typeof wire !== "number") throw new Error(`no wire code ${code}`);
    const error = keyingRefusalToError(
      refusal({ kind: KeyingErrorKind.VERIFICATION, code: wire }),
    );
    expect(error).toEqual(new KeyingVerificationError(code, "refused"));
    expect(error).toBeInstanceOf(KeyingVerificationError);
  }
  // From every wire value there is, including ones no code has.
  for (let wire = 0; wire <= KEYING_VERIFICATION_CODES.length + 1; wire += 1) {
    const error = keyingRefusalToError(
      refusal({ kind: KeyingErrorKind.VERIFICATION, code: wire }),
    );
    const code = KEYING_VERIFICATION_CODES[wire - 1];
    expect(error instanceof KeyingVerificationError ? error.code : null).toBe(
      code ?? null,
    );
    expect(isFault(error)).toBe(code === undefined);
  }
});

test("policy validation codes and wire codes name each other, both ways", () => {
  expect(wireNames(PrincipalPolicyValidationCode)).toEqual(POLICY_CODES);
  for (let wire = 0; wire <= POLICY_CODES.length + 1; wire += 1) {
    const error = keyingRefusalToError(
      refusal({
        kind: KeyingErrorKind.PRINCIPAL_POLICY_VALIDATION,
        policyCode: wire,
        // A policy refusal has no verification code; one is not read.
        code: CoreCode.ROLLBACK,
      }),
    );
    const code = POLICY_CODES[wire - 1];
    expect(
      error instanceof PrincipalPolicyValidationError ? error.code : null,
    ).toBe(code ?? null);
    expect(error.message === "refused").toBe(code !== undefined);
    expect(isFault(error)).toBe(code === undefined);
  }
});

test("a plain error is rebuilt as exactly that", () => {
  const error = keyingRefusalToError(
    refusal({
      kind: KeyingErrorKind.ERROR,
      code: CoreCode.ROLLBACK,
      policyCode: PrincipalPolicyValidationCode.MISSING_STATE,
      message: "Principal container grant is invalid",
    }),
  );
  expect(error.constructor).toBe(Error);
  expect(error.message).toBe("Principal container grant is invalid");
});

test("a refusal of no kind this package knows is a fault", () => {
  for (const kind of [KeyingErrorKind.UNSPECIFIED, 4, 99]) {
    const error = keyingRefusalToError(
      refusal({ kind, code: CoreCode.INVALID_SHAPE }),
    );
    expect(isFault(error)).toBe(true);
    expect(error.message).toEndWith(": refused");
  }
  expect(isFault(keyingRefusalToError(undefined))).toBe(true);
});

test("a refusal the core sends arrives as the error it names", () => {
  const { outcome } = documentKeyingClient.contentRecordNonceDomainHash({
    domain: { json: "[]", notes: [] },
  });
  expect(outcome.case).toBe("refusal");
  expect(
    keyingRefusalToError(
      outcome.case === "refusal" ? outcome.value : undefined,
    ),
  ).toEqual(
    new KeyingVerificationError(
      "invalid_shape",
      "content record nonce domain must be a plain object",
    ),
  );
});

test("a plain error the core sends arrives as a plain error", () => {
  const { outcome } = principalKeyingClient.principalHistoryIndexLeaf({
    state: { json: "[]", notes: [] },
  });
  const error = keyingRefusalToError(
    outcome.case === "refusal" ? outcome.value : undefined,
  );
  expect(error.constructor).toBe(Error);
  expect(error.message).toBe("principal history leaf needs a principal state");
});
