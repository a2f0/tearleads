import { expect, test } from "bun:test";
import { ApiClient } from "@tearleads/api-client";
import {
  deviceSignerName,
  generateSigningSeedAndKeyPair,
  KeyingVerificationError,
  toFingerprint,
} from "@tearleads/crypto";
import { createFixtureUserIdentity } from "../../../test/helpers/data/trustedUserIdentity";
import type { SecurityIncidentContext } from "../../data/shared/securityIncidents";
import type { TrustedUserIdentityResolver } from "../../data/trustedUserIdentity";
import {
  evidence,
  GOOD_KEY,
  membersHistory,
  VERIFIED_ADMIN_A,
} from "../../workflows/organizations/memberships/rosterAdmission.testFixtures";
import {
  isReportedRosterVouchedRecipient,
  loadServedStateEnvelopes,
} from "./recipientAdmission";

const PRINCIPAL_ID = "11111111-1111-4111-8111-111111111111";
const STATE_HASH = "b".repeat(64);

// The real API client marks a 200 that names another state as a shape
// failure; the admission must surface it as tampering, not as an outage, and
// keep a 404 a plain refusal.
test("served envelopes for another state fail verification through the API client", async () => {
  const responses = [
    Response.json({
      envelopes: [],
      epoch: 1,
      principalId: PRINCIPAL_ID,
      principalType: "group",
      stateHash: "d".repeat(64),
    }),
    Response.json({ error: "Principal state not found" }, { status: 404 }),
  ];
  const server = Bun.serve({
    fetch: () => responses.shift() ?? new Response(null, { status: 500 }),
    port: 0,
  });
  try {
    const apiClient = new ApiClient(server.url.origin);
    const state = {
      principalId: PRINCIPAL_ID,
      principalType: "group" as const,
      stateHash: STATE_HASH,
    };

    await expect(
      loadServedStateEnvelopes(apiClient, state),
    ).rejects.toBeInstanceOf(KeyingVerificationError);
    expect(await loadServedStateEnvelopes(apiClient, state)).toBeNull();
  } finally {
    await server.stop(true);
  }
});

// Roster evidence the server served that fails verification is tampering, not
// a refusal: it is recorded before the share fails, so it outlives the error.
test("roster evidence that fails verification is recorded before the share fails", async () => {
  const events: string[] = [];
  const reports: Array<{ error: unknown; context: SecurityIncidentContext }> =
    [];
  const tampering = new KeyingVerificationError(
    "hash_mismatch",
    "Members state envelopes do not match the signed state",
  );

  const carol = await createFixtureUserIdentity({ userId: "carol" });
  const admission = isReportedRosterVouchedRecipient({
    evidence: {
      loadCurrentMembers: async () => {
        throw tampering;
      },
      loadHistoryPage: async () => {
        throw new Error("Unexpected history read");
      },
      loadPin: async () => ({
        encapsulationKeyFingerprint: carol.identity.encapsulationKeyFingerprint,
        signingKeyFingerprint: carol.identity.signingKeyFingerprint,
        identityBundleFingerprint: carol.identityBundleFingerprint,
        verified: false,
      }),
      loadStateEnvelopes: async () => null,
      resolveUserEncryptionKeyFingerprint: async () => null,
    },
    organizationId: "org-1",
    reportSecurityIncident: async (error, context) => {
      events.push("reported");
      reports.push({ context, error });
    },
    resolveTrustedUserIdentity: async (userId) =>
      userId === carol.identity.userId ? carol.identity : null,
    userId: "carol",
  }).catch((error: unknown) => {
    events.push("rejected");
    throw error;
  });

  await expect(admission).rejects.toBe(tampering);
  expect(events).toEqual(["reported", "rejected"]);
  expect(reports).toEqual([
    {
      context: {
        objectId: "carol",
        objectKind: "user",
        operation: "container.share.roster_vouch",
        organizationId: "org-1",
      },
      error: tampering,
    },
  ]);
});

test("staged device-signer fallback runs for unpinned historical admins but never overrides a durable pin mismatch", async () => {
  const adminDeviceId = "11111111-1111-4111-8111-111111111111";
  const adminStateHash = "a".repeat(64);
  const adminDeviceKey = generateSigningSeedAndKeyPair();
  const adminDeviceFp = await toFingerprint(adminDeviceKey.signingPublicKey);
  const unpinnedAdmin = await createFixtureUserIdentity({
    userId: "admin-b",
  });
  const carolFixture = await createFixtureUserIdentity({ userId: "carol" });

  // admin-a (verified durable pin) admits admin-b; admin-b (unpinned) admits
  // carol using admin-b's device key.
  const fixture = await membersHistory([
    { members: { "admin-a": "c".repeat(64) }, signer: "admin-a" },
    {
      members: { "admin-a": "c".repeat(64), "admin-b": GOOD_KEY },
      signer: "admin-a",
    },
    {
      members: {
        "admin-a": "c".repeat(64),
        "admin-b": GOOD_KEY,
        carol: GOOD_KEY,
      },
      signer: "admin-b",
    },
  ]);
  const third = fixture.entries[2];
  if (!third) throw new Error("expected third entry");
  fixture.entries[2] = {
    ...third,
    state: {
      ...third.state,
      signerDeviceId: deviceSignerName({
        deviceId: adminDeviceId,
        stateHash: adminStateHash,
      }),
      signerUserKeyFingerprint: adminDeviceFp,
    },
  };
  // Align projection bundle fingerprints with fixture identities across all states.
  for (const entry of fixture.entries) {
    for (const member of entry.projection) {
      if (member.userId === "admin-b") {
        member.identityBundleFingerprint =
          unpinnedAdmin.identityBundleFingerprint;
      }
      if (member.userId === "carol") {
        member.identityBundleFingerprint =
          carolFixture.identityBundleFingerprint;
      }
    }
  }

  const baseResolver = Object.assign(
    async (userId: string) => {
      if (userId === "admin-b") return unpinnedAdmin.identity;
      if (userId === "carol") return carolFixture.identity;
      return null;
    },
    {
      deviceSigner: async (identity: { readonly userId: string }) =>
        identity.userId === "admin-b" ? adminDeviceKey.signingPublicKey : null,
      withPinnedIdentities: async <T>(
        _userIds: readonly string[],
        run: (
          resolve: (
            userId: string,
          ) => Promise<typeof carolFixture.identity | null>,
        ) => Promise<T>,
      ) =>
        run(async (userId) => {
          if (userId === "admin-b") return unpinnedAdmin.identity;
          if (userId === "carol") return carolFixture.identity;
          return null;
        }),
    },
  ) as unknown as TrustedUserIdentityResolver;

  const carolPin = {
    encapsulationKeyFingerprint:
      carolFixture.identity.encapsulationKeyFingerprint,
    identityBundleFingerprint: carolFixture.identityBundleFingerprint,
    signingKeyFingerprint: carolFixture.identity.signingKeyFingerprint,
    verified: false,
  };
  const adminBDurablePin = {
    encapsulationKeyFingerprint:
      unpinnedAdmin.identity.encapsulationKeyFingerprint,
    identityBundleFingerprint: unpinnedAdmin.identityBundleFingerprint,
    signingKeyFingerprint: unpinnedAdmin.identity.signingKeyFingerprint,
    verified: false,
  };

  // 1. admin-b has NO durable pin: durable verifyDeviceSigner returns false,
  // and staged fallback verifies admin-b's device key -> admitted!
  const unpinnedEvidence = evidence(
    fixture,
    { ...VERIFIED_ADMIN_A, carol: carolPin },
    {
      verifyDeviceSigner: async () => false,
    },
  );
  expect(
    await isReportedRosterVouchedRecipient({
      evidence: unpinnedEvidence,
      organizationId: "org-1",
      reportSecurityIncident: async () => undefined,
      resolveTrustedUserIdentity: baseResolver,
      userId: "carol",
    }),
  ).toBe(true);

  // 2. admin-b HAS a durable pin whose verifyDeviceSigner returns false:
  // must fail with hash_mismatch and NOT fall back to staged!
  const pinnedMismatchEvidence = evidence(
    fixture,
    {
      ...VERIFIED_ADMIN_A,
      "admin-b": adminBDurablePin,
      carol: carolPin,
    },
    {
      verifyDeviceSigner: async () => false,
    },
  );
  await expect(
    isReportedRosterVouchedRecipient({
      evidence: pinnedMismatchEvidence,
      organizationId: "org-1",
      reportSecurityIncident: async () => undefined,
      resolveTrustedUserIdentity: baseResolver,
      userId: "carol",
    }),
  ).rejects.toMatchObject({ code: "hash_mismatch" });
});
