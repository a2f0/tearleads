import { expect, test } from "bun:test";
import { generateSigningSeedAndKeyPair } from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import { PIN_PRINCIPAL_POLICY_CHECKPOINT_SQL } from "../../../../test/helpers/data/principalPolicyCheckpointPins";
import { principalPolicyHead } from "../../../../test/helpers/data/principalPolicyFixtures";
import { createExternallyAuthorizedPrincipalPolicySnapshots } from "../../../../test/helpers/data/principalPolicySnapshots";
import {
  enforcePrincipalPolicySnapshotCheckpoints,
  verifyPrincipalPolicySnapshots,
} from "../../../../test/helpers/data/principalPolicySnapshotVerification";
import { createTestTrustedUserIdentity } from "../../../../test/helpers/data/trustedUserIdentity";
import { KeyingCheckpointRepository } from "../../persistence/keyingCheckpoints/keyingCheckpointRepository";
import {
  openPrincipalPolicyBundleReader,
  PrincipalPolicyBundleRepository,
} from "../../persistence/principalPolicy/principalPolicyBundleRepository";
import {
  commitProjectionCheckpoints,
  createProjectionCheckpointContext,
  observePrincipalPolicy,
} from "../checkpoints/checkpointContext";
import { collectReferencedPrincipalPolicies } from "./principalPolicyVerification";

test("snapshot signer fingerprint mismatch is typed integrity evidence", async () => {
  const fixture = await createExternallyAuthorizedPrincipalPolicySnapshots();
  const wrongKey = generateSigningSeedAndKeyPair().signingPublicKey;
  await expect(
    verifyPrincipalPolicySnapshots({
      snapshots: [fixture.admin],
      resolveUserKey: async (userId) => {
        const identity = await fixture.resolveUserKey(userId);
        return identity
          ? createTestTrustedUserIdentity({
              encapsulationKeyFingerprint: identity.encapsulationKeyFingerprint,
              encapsulationPublicKey: identity.encapsulationPublicKey,
              identityTrustDomain: identity.identityTrustDomain,
              signingKeyFingerprint: identity.signingKeyFingerprint,
              signingPublicKey: wrongKey,
              userId: identity.userId,
            })
          : null;
      },
    }),
  ).rejects.toMatchObject({ code: "signer_mismatch" });
});

test("cached bundle signer mismatch remains typed through projection verification", async () => {
  const fixture = await createExternallyAuthorizedPrincipalPolicySnapshots();
  const database = await createTestExecSql("cached-policy-signer-mismatch");
  const wrongKey = generateSigningSeedAndKeyPair().signingPublicKey;
  try {
    await new PrincipalPolicyBundleRepository(
      database.execSql,
    ).savePrincipalPolicyBundle(fixture.adminBundle, "organization");
    await expect(
      collectReferencedPrincipalPolicies({
        checkpointContext: createProjectionCheckpointContext({
          execSql: database.execSql,
          openPrincipalPolicyBundleReader,
        }),
        organizationId: "organization",
        principalPolicyCache: new Map(),
        references: [principalPolicyHead(fixture.adminBundle)],
        resolveUserKey: async (userId) => {
          const identity = await fixture.resolveUserKey(userId);
          return identity
            ? createTestTrustedUserIdentity({
                encapsulationKeyFingerprint:
                  identity.encapsulationKeyFingerprint,
                encapsulationPublicKey: identity.encapsulationPublicKey,
                identityTrustDomain: identity.identityTrustDomain,
                signingKeyFingerprint: identity.signingKeyFingerprint,
                signingPublicKey: wrongKey,
                userId: identity.userId,
              })
            : null;
        },
      }),
    ).rejects.toMatchObject({ code: "signer_mismatch" });
  } finally {
    database.close();
  }
});

test("verifies a redacted policy through its signed external authority", async () => {
  const fixture = await createExternallyAuthorizedPrincipalPolicySnapshots();
  const verified = await verifyPrincipalPolicySnapshots({
    resolveUserKey: fixture.resolveUserKey,
    snapshots: [fixture.subject, fixture.admin],
  });
  expect(verified).toHaveLength(2);

  await expect(
    verifyPrincipalPolicySnapshots({
      resolveUserKey: fixture.resolveUserKey,
      snapshots: [fixture.subject],
    }),
  ).rejects.toThrow("Principal policy snapshot authority is missing");
});

test("rejects a tampered redacted policy projection", async () => {
  const fixture = await createExternallyAuthorizedPrincipalPolicySnapshots();
  await expect(
    verifyPrincipalPolicySnapshots({
      resolveUserKey: fixture.resolveUserKey,
      snapshots: [{ ...fixture.admin, currentProjection: [] }],
    }),
  ).rejects.toThrow("projection root does not match");
});

test("rejects a signed snapshot that conflicts with the durable policy pin", async () => {
  const fixture = await createExternallyAuthorizedPrincipalPolicySnapshots();
  const { close, execSql } = await createTestExecSql(
    "principal-policy-snapshot-verification",
  );
  try {
    const state = fixture.admin.currentState;
    await new KeyingCheckpointRepository(execSql).loadPrincipalPolicyCheckpoint(
      state.principalType,
      state.principalId,
    );
    await execSql(PIN_PRINCIPAL_POLICY_CHECKPOINT_SQL, [
      state.principalType,
      state.principalId,
      state.version,
      "f".repeat(64),
      "2026-08-27T00:00:00.000Z",
      "snapshot-test-org",
    ]);

    const policies = await verifyPrincipalPolicySnapshots({
      resolveUserKey: fixture.resolveUserKey,
      snapshots: [fixture.admin],
    });
    await expect(
      enforcePrincipalPolicySnapshotCheckpoints({ execSql, policies }),
    ).rejects.toMatchObject({ code: "equivocation" });
  } finally {
    close();
  }
});

test("atomically pins first-seen purge policy snapshots", async () => {
  const fixture = await createExternallyAuthorizedPrincipalPolicySnapshots();
  const policies = await verifyPrincipalPolicySnapshots({
    resolveUserKey: fixture.resolveUserKey,
    snapshots: [fixture.subject, fixture.admin],
  });
  const { close, execSql } = await createTestExecSql(
    "principal-policy-snapshot-first-pin",
  );
  try {
    const context = createProjectionCheckpointContext({
      execSql,
      openPrincipalPolicyBundleReader,
      organizationId: "snapshot-test-org",
    });
    for (const policy of policies) observePrincipalPolicy(context, policy);
    await commitProjectionCheckpoints(context);

    for (const policy of policies) {
      await expect(
        new KeyingCheckpointRepository(execSql).loadPrincipalPolicyCheckpoint(
          policy.principalType,
          policy.principalId,
        ),
      ).resolves.toMatchObject({
        stateHash: policy.stateHash,
        version: policy.version,
      });
    }
  } finally {
    close();
  }
});

test("atomic purge policy pinning rejects a checkpoint race", async () => {
  const fixture = await createExternallyAuthorizedPrincipalPolicySnapshots();
  const policies = await verifyPrincipalPolicySnapshots({
    resolveUserKey: fixture.resolveUserKey,
    snapshots: [fixture.subject, fixture.admin],
  });
  const { close, execSql } = await createTestExecSql(
    "principal-policy-snapshot-race",
  );
  try {
    const context = createProjectionCheckpointContext({
      execSql,
      openPrincipalPolicyBundleReader,
    });
    for (const policy of policies) observePrincipalPolicy(context, policy);
    const raced = policies[0];
    if (!raced) throw new Error("Expected a policy snapshot");
    await new KeyingCheckpointRepository(execSql).loadPrincipalPolicyCheckpoint(
      raced.principalType,
      raced.principalId,
    );
    await execSql(PIN_PRINCIPAL_POLICY_CHECKPOINT_SQL, [
      raced.principalType,
      raced.principalId,
      raced.version,
      "e".repeat(64),
      "2026-08-27T00:00:00.000Z",
      "snapshot-test-org",
    ]);

    await expect(commitProjectionCheckpoints(context)).rejects.toMatchObject({
      code: "equivocation",
    });
    const untouched = policies[1];
    if (!untouched) throw new Error("Expected an atomic policy batch");
    await expect(
      new KeyingCheckpointRepository(execSql).loadPrincipalPolicyCheckpoint(
        untouched.principalType,
        untouched.principalId,
      ),
    ).resolves.toBeNull();
  } finally {
    close();
  }
});
