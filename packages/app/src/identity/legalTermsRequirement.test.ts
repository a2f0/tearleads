import { expect, test } from "bun:test";
import {
  type LegalTermsRequirementInput,
  legalTermsRequirement,
} from "./legalTermsRequirement";

const RESTORED: LegalTermsRequirementInput = {
  accountBinding: "unbound",
  agreed: false,
  identityRestored: true,
  recovered: false,
};

test("an agreement, a recovered passphrase, or an existing account needs nothing more", () => {
  for (const reason of ["agreed", "recovered", "hasAccount"] as const) {
    expect(legalTermsRequirement({ ...RESTORED, [reason]: true })).toBe(
      "not-required",
    );
  }
});

test("a key made on this page asks without reading any binding", () => {
  expect(
    legalTermsRequirement({
      ...RESTORED,
      accountBinding: "reading",
      identityRestored: false,
    }),
  ).toBe("required");
});

test("a stored key asks only once the device says no account holds it", () => {
  for (const [accountBinding, requirement] of [
    ["unknown", "checking"],
    ["reading", "checking"],
    ["unbound", "required"],
    ["bound", "not-required"],
  ] as const) {
    expect(legalTermsRequirement({ ...RESTORED, accountBinding })).toBe(
      requirement,
    );
  }
});
