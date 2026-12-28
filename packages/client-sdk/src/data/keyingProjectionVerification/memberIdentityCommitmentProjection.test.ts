import { expect, test } from "bun:test";
import {
  computePrincipalMembershipRoot,
  computeUserIdentityBundleFingerprint,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  getPrincipalPolicyTransitionMismatch,
  type PrincipalProjectionMember,
  toFingerprint,
  verifyPrincipalPolicyBundle,
} from "@tearleads/crypto";
import {
  createBundle,
  createPolicySigner,
  signPolicyState,
} from "@tearleads/crypto/principal-policy-test-fixtures";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createMemberIdentityCommitmentTraceRecorder,
  MEMBER_IDENTITY_BUNDLE_VARIANTS,
  type MemberIdentityBundleVariant,
  type MemberIdentityOutcome,
  type MemberIdentityPrincipalKind,
  persistMemberIdentityCommitmentTrace,
} from "@tearleads/test-utils";

/**
 * Projects runs of the real `@tearleads/crypto` / Rust `@tearleads/core`
 * identity-bundle commitment and principal-policy transition verifiers onto
 * `formal/tla/local-trust/MemberIdentityCommitment.tla` for both `group` and
 * `organization` principal kinds. Replayed through TLC by
 * `scripts/protocol/checkMemberIdentityProjection.ts`.
 */

const TRUST_DOMAIN = "https://api.example.test";
const ALT_TRUST_DOMAIN = "https://evil.example.test";
const MEMBER_USER_ID = "user-member";
const ALT_USER_ID = "user-impostor";

async function canonicalTupleFingerprint(input: {
  readonly domain: string;
  readonly userId: string;
  readonly signingSuite: string;
  readonly signingPublicKey: Uint8Array;
  readonly kemSuite: string;
  readonly encapsulationPublicKey: Uint8Array;
}): Promise<string> {
  const tuple = JSON.stringify([
    "tearleads.identity-link.v1",
    input.domain,
    input.userId,
    input.signingSuite,
    bytesToBase64(input.signingPublicKey),
    input.kemSuite,
    bytesToBase64(input.encapsulationPublicKey),
  ]);
  return toFingerprint(new TextEncoder().encode(tuple));
}

async function buildBundleFingerprints(): Promise<
  Readonly<Record<MemberIdentityBundleVariant, string>>
> {
  const baseSigning = generateSigningSeedAndKeyPair();
  const altSigning = generateSigningSeedAndKeyPair();
  const baseKem = generateKemSeedAndKeyPair();
  const altKem = generateKemSeedAndKeyPair();
  const defaults = {
    identityTrustDomain: TRUST_DOMAIN,
    userId: MEMBER_USER_ID,
    signingPublicKey: baseSigning.signingPublicKey,
    encapsulationPublicKey: baseKem.publicKey,
  };
  const fp = (overrides: Partial<typeof defaults> = {}) =>
    computeUserIdentityBundleFingerprint({ ...defaults, ...overrides });

  const original = await fp();
  // Confirm the canonical suite-tagged tuple matches the Rust core's
  // `user_identity_bundle_fingerprint` byte-for-byte before mutating suite tags.
  const suiteFp = (signingSuite: string, kemSuite: string) =>
    canonicalTupleFingerprint({
      domain: TRUST_DOMAIN,
      userId: MEMBER_USER_ID,
      signingSuite,
      signingPublicKey: baseSigning.signingPublicKey,
      kemSuite,
      encapsulationPublicKey: baseKem.publicKey,
    });
  expect(await suiteFp("ML-DSA-87", "ML-KEM-1024")).toBe(original);

  return {
    original,
    domain: await fp({ identityTrustDomain: ALT_TRUST_DOMAIN }),
    user: await fp({ userId: ALT_USER_ID }),
    signingSuite: await suiteFp("ML-DSA-65", "ML-KEM-1024"),
    signingKey: await fp({ signingPublicKey: altSigning.signingPublicKey }),
    kemSuite: await suiteFp("ML-DSA-87", "ML-KEM-768"),
    kemKey: await fp({ encapsulationPublicKey: altKem.publicKey }),
  };
}

async function runCommitmentScenario(
  kind: MemberIdentityPrincipalKind,
): Promise<void> {
  const admin = await createPolicySigner("user-admin", {
    identityTrustDomain: TRUST_DOMAIN,
  });
  const fingerprints = await buildBundleFingerprints();
  const principalId =
    kind === "group"
      ? "11111111-1111-4111-8111-111111111111"
      : "22222222-2222-4222-8222-222222222222";
  const recorder = createMemberIdentityCommitmentTraceRecorder(
    `commitment-${kind}`,
    kind,
  );

  const initialProjection: readonly PrincipalProjectionMember[] = [
    {
      userId: admin.userId,
      role: "admin",
      identityBundleFingerprint: admin.identityBundleFingerprint,
    },
    {
      userId: MEMBER_USER_ID,
      role: "member",
      identityBundleFingerprint: fingerprints.original,
    },
  ];
  const members = initialProjection.map(({ userId }) => ({ userId }));
  const v1 = await signPolicyState({
    principalType: kind,
    principalId,
    version: 1,
    keyEpoch: 1,
    prevStateHash: null,
    members,
    projection: initialProjection,
    signer: admin,
  });
  const baseMembershipRoot = await computePrincipalMembershipRoot(members);
  expect(v1.state.membershipRoot).toBe(baseMembershipRoot);

  // Verify the signed v1 projection bundle through the Rust-backed policy verifier.
  const verifiedV1 = await verifyPrincipalPolicyBundle({
    bundle: createBundle({ current: v1 }),
    signerPublicKeys: [admin],
  });
  expect(verifiedV1.ok).toBe(true);
  if (!verifiedV1.ok) {
    throw verifiedV1.error;
  }
  const committedMember = verifiedV1.value.projection.find(
    (entry) => entry.userId === MEMBER_USER_ID,
  );
  expect(committedMember?.identityBundleFingerprint).toBe(
    fingerprints.original,
  );

  const projectionFor = (variant: MemberIdentityBundleVariant) =>
    initialProjection.map((member) =>
      member.userId === MEMBER_USER_ID
        ? { ...member, identityBundleFingerprint: fingerprints[variant] }
        : member,
    );

  // Receive(b): substituting any single-field mutated bundle into the signed
  // projection without re-signing must fail `verifyPrincipalPolicyBundle`
  // (Rust `entry.rs` projection-root check), and the bundle fingerprint itself
  // must differ from the verified committed projection entry.
  for (const variant of MEMBER_IDENTITY_BUNDLE_VARIANTS) {
    const candidateProjection = projectionFor(variant);
    const verifiedCandidate = await verifyPrincipalPolicyBundle({
      bundle: {
        ...createBundle({ current: v1 }),
        currentProjection: candidateProjection,
      },
      signerPublicKeys: [admin],
    });
    if (variant === "original") {
      expect(verifiedCandidate.ok).toBe(true);
      expect(committedMember?.identityBundleFingerprint).toBe(
        fingerprints[variant],
      );
    } else {
      expect(verifiedCandidate.ok).toBe(false);
      if (!verifiedCandidate.ok) {
        expect(verifiedCandidate.error.code).toBe("hash_mismatch");
      }
      expect(committedMember?.identityBundleFingerprint).not.toBe(
        fingerprints[variant],
      );
    }
    const outcome: MemberIdentityOutcome = verifiedCandidate.ok
      ? "accepted"
      : "refused";
    recorder.record({
      action: "Receive",
      bundle: variant,
      observed: { outcome },
    });
  }

  // Continue(b): an authorized v2 successor for the same continuing userId and
  // role (even rotating the principal's own key epoch) must accept the original
  // bundle and refuse every single-field bundle replacement in both the shared
  // API/TS transition checker and Rust-backed `verifyPrincipalPolicyBundle`.
  for (const variant of MEMBER_IDENTITY_BUNDLE_VARIANTS) {
    const v2 = await signPolicyState({
      principalType: kind,
      principalId,
      version: 2,
      keyEpoch: 2,
      prevStateHash: v1.state.stateHash,
      members,
      projection: projectionFor(variant),
      signer: admin,
    });
    expect(v2.state.membershipRoot).toBe(baseMembershipRoot);

    const tsMismatch = getPrincipalPolicyTransitionMismatch({
      previous: v1.entry,
      current: v2.entry,
    });
    const bundleResult = await verifyPrincipalPolicyBundle({
      bundle: createBundle({ current: v2, previous: [v1.entry] }),
      signerPublicKeys: [admin],
    });

    if (variant === "original") {
      expect(tsMismatch).toBeNull();
      expect(bundleResult.ok).toBe(true);
    } else {
      expect(tsMismatch?.code).toBe("member_identity_changed");
      expect(bundleResult.ok).toBe(false);
    }
    const outcome: MemberIdentityOutcome =
      tsMismatch === null && bundleResult.ok ? "accepted" : "refused";
    recorder.record({
      action: "Continue",
      bundle: variant,
      observed: { outcome },
    });
  }

  persistMemberIdentityCommitmentTrace(recorder.trace());
}

test("group projections commit the full identity bundle on Receive and forbid continuing-member replacement on Continue", async () => {
  await runCommitmentScenario("group");
});

test("organization projections commit the full identity bundle on Receive and forbid continuing-member replacement on Continue", async () => {
  await runCommitmentScenario("organization");
});
