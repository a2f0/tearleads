import { expect, test } from "bun:test";
import {
  authChallengeSigningBytes,
  canonicalAuthOrigin,
  generateChallenge,
  twoFactorEnableSigningBytes,
  twoFactorSetupSigningBytes,
} from "./challenge";

test("generates 32 bytes by default", () => {
  const challenge = generateChallenge();
  expect(challenge).toBeInstanceOf(Uint8Array);
  expect(challenge.length).toBe(32);
});

test("generates custom length", () => {
  const challenge = generateChallenge(64);
  expect(challenge.length).toBe(64);
});

test("generates unique values", () => {
  const a = generateChallenge();
  const b = generateChallenge();
  expect(a).not.toEqual(b);
});

test("auth challenge signing bytes are domain-bound", () => {
  const apiOrigin = "https://api.example.test";
  const challengeHex = "a".repeat(64);
  const fingerprint = "b".repeat(64);
  const encoded = new TextDecoder().decode(
    authChallengeSigningBytes({ apiOrigin, challengeHex, fingerprint }),
  );

  expect(encoded).toBe(
    `{"domain":"tearleads.auth.challenge.v2","payload":{"apiOrigin":"${apiOrigin}","challenge":"${challengeHex}","fingerprint":"${fingerprint}"}}`,
  );
  expect(() =>
    authChallengeSigningBytes({ apiOrigin, challengeHex: "abc", fingerprint }),
  ).toThrow("Authentication challenge must be canonical hex");
  expect(() =>
    authChallengeSigningBytes({
      apiOrigin,
      challengeHex: "A".repeat(64),
      fingerprint,
    }),
  ).toThrow("Authentication challenge must be canonical hex");
  expect(() =>
    authChallengeSigningBytes({
      apiOrigin,
      challengeHex,
      fingerprint: "B".repeat(64),
    }),
  ).toThrow("Authentication fingerprint must be a SHA-256 hex string");
});

test("a challenge signed for one API origin is not the bytes of another", () => {
  const input = { challengeHex: "a".repeat(64), fingerprint: "b".repeat(64) };
  expect(
    authChallengeSigningBytes({ ...input, apiOrigin: "https://api.a.test" }),
  ).not.toEqual(
    authChallengeSigningBytes({ ...input, apiOrigin: "https://api.b.test" }),
  );
  expect(() =>
    authChallengeSigningBytes({ ...input, apiOrigin: "https://api.a.test/" }),
  ).toThrow("Authentication origin must be canonical");
});

test("the authentication origin is the scheme, host and port alone", () => {
  expect(canonicalAuthOrigin("https://api.a.test/v1/")).toBe(
    "https://api.a.test",
  );
  expect(canonicalAuthOrigin("http://127.0.0.1:3001")).toBe(
    "http://127.0.0.1:3001",
  );
  expect(() => canonicalAuthOrigin("/api")).toThrow("absolute URL");
  expect(() => canonicalAuthOrigin("ftp://api.a.test")).toThrow(
    "http or https",
  );
});

test("two-factor root-key signing bytes are domain- and origin-separated from login", () => {
  const apiOrigin = "https://api.example.test";
  const challengeHex = "a".repeat(64);
  const fingerprint = "b".repeat(64);
  const loginBytes = authChallengeSigningBytes({
    apiOrigin,
    challengeHex,
    fingerprint,
  });
  const setupBytes = twoFactorSetupSigningBytes({
    apiOrigin,
    challengeHex,
    fingerprint,
  });
  const enableBytes = twoFactorEnableSigningBytes({
    apiOrigin,
    fingerprint,
    setupChallenge: challengeHex,
  });

  expect(new TextDecoder().decode(setupBytes)).toBe(
    `{"domain":"tearleads.auth.two-factor-setup.v1","payload":{"apiOrigin":"${apiOrigin}","challenge":"${challengeHex}","fingerprint":"${fingerprint}"}}`,
  );
  expect(new TextDecoder().decode(enableBytes)).toBe(
    `{"domain":"tearleads.auth.two-factor-enable.v1","payload":{"apiOrigin":"${apiOrigin}","fingerprint":"${fingerprint}","setupChallenge":"${challengeHex}"}}`,
  );
  expect(setupBytes).not.toEqual(loginBytes);
  expect(enableBytes).not.toEqual(loginBytes);
  expect(setupBytes).not.toEqual(enableBytes);
  expect(
    twoFactorSetupSigningBytes({
      apiOrigin: "https://api.a.test",
      challengeHex,
      fingerprint,
    }),
  ).not.toEqual(
    twoFactorSetupSigningBytes({
      apiOrigin: "https://api.b.test",
      challengeHex,
      fingerprint,
    }),
  );
  expect(
    twoFactorEnableSigningBytes({
      apiOrigin: "https://api.a.test",
      fingerprint,
      setupChallenge: challengeHex,
    }),
  ).not.toEqual(
    twoFactorEnableSigningBytes({
      apiOrigin: "https://api.b.test",
      fingerprint,
      setupChallenge: challengeHex,
    }),
  );
  expect(() =>
    twoFactorEnableSigningBytes({
      apiOrigin,
      fingerprint,
      setupChallenge: "not-hex",
    }),
  ).toThrow("Two-factor setup challenge must be canonical hex");
});
