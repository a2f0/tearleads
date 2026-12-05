import { expect, test } from "bun:test";
import { LEGAL_TERMS_VERSION } from "@tearleads/validators/legalTerms";
import { registerSessionIdentity } from "./sessionRegistration";
import type { Session, SessionDependencies } from "./sessionTypes";

test("registration refuses a descriptor it cannot seal before reading anything", async () => {
  const untouched = <T extends object>(name: string): T =>
    new Proxy({} as T, {
      get: (_target, key) => {
        throw new Error(`${name}.${String(key)} was read`);
      },
    });
  await expect(
    registerSessionIdentity(
      untouched<SessionDependencies>("dependencies"),
      untouched<Session>("session"),
      {
        acceptedLegalTermsVersion: LEGAL_TERMS_VERSION,
        deviceDescriptor: { os: "a\nb", platform: "web" },
      },
    ),
  ).rejects.toBeInstanceOf(RangeError);
});
