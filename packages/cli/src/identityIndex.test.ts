import { expect, test } from "bun:test";
import {
  decodeIdentityIndex,
  displayPrefixLength,
  encodeIdentityIndex,
  formatIdentityLine,
  formatIdentitySummary,
  normalizeIdentityLabel,
  resolveIdentitySelector,
  salvageFingerprintsFromRawIndex,
} from "./identityIndex";

const FP_A = `aaaa11112222${"a".repeat(52)}`;
const FP_B = `aaaa11113333${"b".repeat(52)}`;
const FP_C = `cccc99998888${"c".repeat(52)}`;
const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const USER_C = "33333333-3333-4333-8333-333333333333";

test("label normalization trims valid labels and rejects invalid ones", () => {
  expect(normalizeIdentityLabel("  Work Account  ")).toBe("Work Account");
  expect(() => normalizeIdentityLabel("   ")).toThrow(
    "--label cannot be empty.",
  );
  expect(() => normalizeIdentityLabel("work\nprod")).toThrow(
    "--label cannot contain control characters.",
  );
  expect(() => normalizeIdentityLabel("a".repeat(65))).toThrow(
    "--label must be at most 64 characters.",
  );
  expect(() => normalizeIdentityLabel("A".repeat(64))).toThrow(
    "--label cannot be a 64-character hex fingerprint.",
  );
});

test("index encoding round-trips labels with spaces, quotes, and Unicode", () => {
  const index = {
    active: FP_A,
    identities: [
      { label: 'Work "HQ" Café', signingFingerprint: FP_A, userId: USER_A },
      { signingFingerprint: FP_B, userId: USER_B },
    ],
  };
  const encoded = encodeIdentityIndex(index);
  expect(encoded).toMatch(/^v1\.[A-Za-z0-9_-]+$/u);
  expect(decodeIdentityIndex(encoded, "production")).toEqual(index);
});

test("decodeIdentityIndex rejects future versions and damaged payloads", () => {
  expect(() => decodeIdentityIndex("v2.e30", "staging")).toThrow(
    "Saved identities for staging (com.tearleads.cli.identities / staging) were written by a newer version of tearleads. Update tearleads to use them.",
  );
  for (const damaged of [
    "not-versioned",
    "v0.e30",
    "v1.not+base64url",
    `v1.${Buffer.from("not json").toString("base64url")}`,
    `v1.${Buffer.from(JSON.stringify({ active: FP_A, identities: [] })).toString("base64url")}`,
    `v1.${Buffer.from(
      JSON.stringify({
        active: FP_A,
        identities: [
          { label: "work", signingFingerprint: FP_A, userId: USER_A },
          { label: "WORK", signingFingerprint: FP_B, userId: USER_B },
        ],
      }),
    ).toString("base64url")}`,
    `v1.${Buffer.from(
      JSON.stringify({
        active: FP_A,
        identities: [
          { signingFingerprint: FP_A, userId: USER_A },
          { signingFingerprint: FP_A, userId: USER_B },
        ],
      }),
    ).toString("base64url")}`,
  ]) {
    expect(() => decodeIdentityIndex(damaged, "production")).toThrow(
      "Saved identities for production could not be read; the stored index (com.tearleads.cli.identities / production) is damaged.",
    );
  }
});

test("salvageFingerprintsFromRawIndex extracts fingerprints from damaged payloads", () => {
  const payload = Buffer.from(
    `{"identities":[{"signingFingerprint":"${FP_A}"},{"signingFingerprint":"${FP_B}"`,
    "utf8",
  ).toString("base64url");
  expect(salvageFingerprintsFromRawIndex(`v1.${payload}`).sort()).toEqual(
    [FP_A, FP_B].sort(),
  );
  expect(salvageFingerprintsFromRawIndex(`garbage ${FP_C} garbage`)).toEqual([
    FP_C,
  ]);
});

test("selectors require >= 4 hex chars for prefixes and reject label/prefix collisions", () => {
  const index = {
    active: FP_A,
    identities: [
      { label: "work", signingFingerprint: FP_A, userId: USER_A },
      { label: "aaaa11112222", signingFingerprint: FP_B, userId: USER_B },
      { label: "ccc", signingFingerprint: FP_C, userId: USER_C },
    ],
  };

  expect(
    resolveIdentitySelector(index, "WORK", "production").signingFingerprint,
  ).toBe(FP_A);
  // Short exact labels (< 4 chars) still match as labels.
  expect(
    resolveIdentitySelector(index, "CCC", "production").signingFingerprint,
  ).toBe(FP_C);
  // Fewer than 4 hex chars do NOT match a fingerprint prefix.
  expect(() => resolveIdentitySelector(index, "aaa", "production")).toThrow(
    'No saved identity on production matches "aaa".',
  );
  // A selector matching one identity's label AND another's prefix is refused.
  expect(() =>
    resolveIdentitySelector(index, "aaaa11112222", "production"),
  ).toThrow("matches multiple saved identities on production");
  // Longer hex prefix still uniquely selects FP_A.
  expect(
    resolveIdentitySelector(index, "aaaa11112222a", "production")
      .signingFingerprint,
  ).toBe(FP_A);
  // Ambiguous hex prefix lists matching identities.
  expect(() =>
    resolveIdentitySelector(index, "aaaa1111", "production"),
  ).toThrow("matches multiple saved identities on production");
  // Unknown selector reports cleanly.
  expect(() =>
    resolveIdentitySelector(index, "deadbeef", "production"),
  ).toThrow('No saved identity on production matches "deadbeef".');
});

test("displayPrefixLength expands when two fingerprints share 12 chars", () => {
  const fp1 = `${"a".repeat(14)}1${"0".repeat(49)}`;
  const fp2 = `${"a".repeat(14)}2${"0".repeat(49)}`;
  const identities = [
    { label: "one", signingFingerprint: fp1, userId: USER_A },
    { signingFingerprint: fp2, userId: USER_B },
  ];
  const [first, second] = identities;
  if (!first || !second) throw new Error("expected two identities");
  expect(displayPrefixLength(identities)).toBe(15);
  expect(formatIdentityLine(first, { active: true, prefixLength: 15 })).toBe(
    `* ${fp1.slice(0, 15)}  ${USER_A}  one`,
  );
  expect(formatIdentityLine(second, { active: false, prefixLength: 15 })).toBe(
    `  ${fp2.slice(0, 15)}  ${USER_B}`,
  );
  expect(formatIdentitySummary(first)).toBe(`${fp1.slice(0, 12)} (one)`);
  expect(formatIdentitySummary(second)).toBe(fp2.slice(0, 12));
});
