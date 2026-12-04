import { expect, test } from "bun:test";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  KeyingVerificationError,
  toFingerprint,
  type UserDeviceChainProgress,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type { TrustedUserIdentityResolver } from "../../data/trustedUserIdentity";
import type { loadCurrentOrganizationAuthority } from "../../workflows/organizations/currentOrganizationAuthority";
import type { InternalWorkflowRuntimeInput } from "../runtime/workflowRuntime";
import {
  readOrganizationGroupEnvelopesReadOnly,
  resolveMemberCurrentKeyEpochs,
} from "./sharedGroupEpochRotationScan";

async function fakeTrustedIdentity(userId: string) {
  const signing = generateSigningSeedAndKeyPair();
  const kem = generateKemSeedAndKeyPair();
  return {
    encapsulationKeyFingerprint: await toFingerprint(kem.publicKey),
    encapsulationPublicKey: kem.publicKey,
    signingKeyFingerprint: await toFingerprint(signing.signingPublicKey),
    signingPublicKey: signing.signingPublicKey,
    userId,
  };
}

test("resolveMemberCurrentKeyEpochs bounds concurrency and isolates per-member KeyingVerificationError and network errors", async () => {
  const userIds = ["u1", "u2", "u3", "u4", "u5", "u6"];
  const identities = new Map(
    await Promise.all(
      userIds.map(async (id) => [id, await fakeTrustedIdentity(id)] as const),
    ),
  );
  let active = 0;
  let maxConcurrent = 0;
  const incidents: unknown[] = [];
  const logged: unknown[] = [];
  const resolveTrustedUserIdentity = Object.assign(
    async (userId: string) => identities.get(userId) ?? null,
    {
      userDeviceChain: async (identity: { readonly userId: string }) => {
        active += 1;
        maxConcurrent = Math.max(maxConcurrent, active);
        await new Promise((resolve) => setTimeout(resolve, 15));
        active -= 1;
        const uid = identity.userId;
        if (uid === "u2") {
          throw new KeyingVerificationError(
            "signature_mismatch",
            "bad peer chain",
          );
        }
        if (uid === "u4") {
          throw new Error("transient timeout");
        }
        const id = identities.get(uid);
        if (!id) return null;
        const keyEpoch = Number(uid.slice(1));
        const encodedPublicKey = bytesToBase64(id.encapsulationPublicKey);
        return {
          head: {
            keyEpoch,
            userEncryptionKeyFingerprint: id.encapsulationKeyFingerprint,
            version: keyEpoch,
          },
          keyEpochs: Array.from({ length: keyEpoch }, (_, index) => ({
            keyEpoch: index + 1,
            userEncryptionKeyFingerprint: id.encapsulationKeyFingerprint,
            userEncryptionPublicKey: encodedPublicKey,
          })),
          stateHashes: [`state-${uid}`],
          userId: uid,
        } as unknown as UserDeviceChainProgress;
      },
    },
  ) as unknown as TrustedUserIdentityResolver;

  const epochs = await resolveMemberCurrentKeyEpochs({
    logError: (msg) => logged.push(msg),
    organizationId: "org-shared",
    reportSecurityIncident: async (incident) => {
      incidents.push(incident);
    },
    resolveTrustedUserIdentity,
    stillCurrent: () => true,
    userIds,
  });

  // Bounded concurrency <= 4 even with 6 members.
  expect(maxConcurrent).toBeLessThanOrEqual(4);
  expect(maxConcurrent).toBeGreaterThan(1);
  // Healthy members resolved despite u2's verification error and u4's outage.
  expect(Object.fromEntries(epochs)).toEqual({
    u1: 1,
    u3: 3,
    u5: 5,
    u6: 6,
  });
  expect(incidents).toHaveLength(1);
  expect(logged).toHaveLength(1);
});

test("readOrganizationGroupEnvelopesReadOnly skips non-admins, aborts on superseded authority, and isolates unreadable custom groups", async () => {
  const logged: unknown[] = [];
  const runtime = {
    infra: { execSql: async () => [] },
    principalPolicies: {
      createCurrentPolicyResolver: () => undefined,
    },
    util: {
      logError: (msg: unknown) => logged.push(msg),
      reportSecurityIncident: async () => undefined,
    },
  } as unknown as InternalWorkflowRuntimeInput;

  const makeAuthority = (options: {
    readonly adminIds: readonly string[];
    readonly failGroupId?: string;
    readonly stillCurrentAfterFirstGroup?: boolean;
  }) => {
    let readCalls = 0;
    return {
      admins: {
        current: {
          currentMemberEnvelopes: {
            envelopes: [{ userId: "admin-1", userKeyEpoch: 1 }],
          },
        },
        policy: {
          projection: options.adminIds.map((userId) => ({
            role: "admin",
            userId,
          })),
        },
      },
      descriptor: {
        adminGroupId: "admins",
        groupHeads: [
          { principalId: "admins" },
          { principalId: "members" },
          { principalId: "bad-group" },
          { principalId: "good-group" },
        ],
        memberGroupId: "members",
      },
      readGroup: async (groupId: string) => {
        readCalls += 1;
        if (groupId === options.failGroupId) {
          throw new Error("group unreadable");
        }
        return {
          current: {
            currentMemberEnvelopes: {
              envelopes: [{ userId: "bob", userKeyEpoch: 1 }],
            },
          },
        };
      },
      stillCurrent: () =>
        options.stillCurrentAfterFirstGroup === false ? readCalls === 0 : true,
    } as unknown as Awaited<
      ReturnType<typeof loadCurrentOrganizationAuthority>
    >;
  };

  // 1. Non-admin signer returns null immediately without reading other groups.
  const nonAdmin = await readOrganizationGroupEnvelopesReadOnly({
    loadAuthority: async () => makeAuthority({ adminIds: ["other-admin"] }),
    organizationId: "org-shared",
    runtime,
    signerUserId: "member-1",
    stillCurrent: () => true,
  });
  expect(nonAdmin).toBeNull();

  // 2. Authority becoming non-current mid-scan returns null (never partial scan).
  const superseded = await readOrganizationGroupEnvelopesReadOnly({
    loadAuthority: async () =>
      makeAuthority({
        adminIds: ["admin-1"],
        stillCurrentAfterFirstGroup: false,
      }),
    organizationId: "org-shared",
    runtime,
    signerUserId: "admin-1",
    stillCurrent: () => true,
  });
  expect(superseded).toBeNull();

  // 3. One unreadable custom group is logged and skipped while other groups scan.
  const isolated = await readOrganizationGroupEnvelopesReadOnly({
    loadAuthority: async () =>
      makeAuthority({ adminIds: ["admin-1"], failGroupId: "bad-group" }),
    organizationId: "org-shared",
    runtime,
    signerUserId: "admin-1",
    stillCurrent: () => true,
  });
  expect(isolated?.groups.map((g) => g.groupId)).toEqual([
    "admins",
    "members",
    "good-group",
  ]);
  expect(logged).toHaveLength(1);
});
