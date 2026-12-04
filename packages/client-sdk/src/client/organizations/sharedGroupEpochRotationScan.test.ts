import { expect, test } from "bun:test";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  KeyingVerificationError,
  toFingerprint,
  type UserDeviceChainProgress,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { ProjectionDependencyUnavailableError } from "../../data/shared/dependencyUnavailable";
import { createDomainScope } from "../../data/shared/domainScope";
import type { TrustedUserIdentityResolver } from "../../data/trustedUserIdentity";
import type { OrganizationDirectoryAndGroups } from "../../workflows/organizations";
import type { loadCurrentOrganizationAuthority } from "../../workflows/organizations/currentOrganizationAuthority";
import type {
  InternalRuntime,
  InternalWorkflowRuntimeInput,
} from "../runtime/workflowRuntime";
import type { OrganizationReadModelCoordinator } from "./organizationReadModelCoordinator";
import { rotateStaleSharedOrganizationGroups } from "./sharedGroupEpochRotation";
import { createSharedOrgRotationPorts } from "./sharedGroupEpochRotationPorts";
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

  // 1. Non-admin signer returns `not_admin` without reading other groups.
  const nonAdmin = await readOrganizationGroupEnvelopesReadOnly({
    loadAuthority: async () => makeAuthority({ adminIds: ["other-admin"] }),
    organizationId: "org-shared",
    runtime,
    signerUserId: "member-1",
    stillCurrent: () => true,
  });
  expect(nonAdmin).toEqual({ status: "not_admin" });

  // 2. Authority becoming non-current mid-scan returns `superseded` (never partial scan).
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
  expect(superseded).toEqual({ status: "superseded" });

  // 3. One unreadable custom group is recorded in unreadableGroupIds while others scan.
  const isolated = await readOrganizationGroupEnvelopesReadOnly({
    loadAuthority: async () =>
      makeAuthority({ adminIds: ["admin-1"], failGroupId: "bad-group" }),
    organizationId: "org-shared",
    runtime,
    signerUserId: "admin-1",
    stillCurrent: () => true,
  });
  expect(isolated.status).toBe("ok");
  if (isolated.status === "ok") {
    expect(isolated.groups.map((g) => g.groupId)).toEqual([
      "admins",
      "members",
      "good-group",
    ]);
    expect(isolated.unreadableGroupIds).toEqual(["bad-group"]);
  }
  expect(logged).toHaveLength(1);
});

function createRealReaderRuntime() {
  const signing = generateSigningSeedAndKeyPair();
  const logged: unknown[] = [];
  const workflowInput = {
    auth: {
      authToken: "token",
      defaultOrganizationId: "org-personal",
      isAuthenticated: true,
      organizationId: "org-shared",
      userId: "admin-1",
    },
    crypto: {
      artifactSigner: null,
      encapsulationKeyPair: null,
      signingFingerprint: "fp-admin-1",
      signingKeyPair: signing,
      userEncryptionSecretKeys: [],
    },
    infra: { dbStatus: "ready", execSql: async () => [] },
    principalPolicies: { createCurrentPolicyResolver: () => undefined },
    resolveTrustedUserIdentity: Object.assign(async () => null, {
      userDeviceChain: async () => null,
    }),
    state: { domainScope: createDomainScope(), online: true },
    util: {
      logError: (msg: unknown) => logged.push(msg),
      reportSecurityIncident: async () => undefined,
    },
  } as unknown as InternalWorkflowRuntimeInput;
  const runtime = {
    identityTrustDomain: "https://api.example.test",
    sessionGeneration: 1,
    workflowInput: () => workflowInput,
  } as unknown as InternalRuntime;
  return { logged, runtime, workflowInput };
}

test("real readOrganizationGroupEnvelopesReadOnly fails closed on superseded or unreadable retry rechecks and unreadable initial scans", async () => {
  const { runtime, workflowInput } = createRealReaderRuntime();
  const makeAuthority = (options: {
    readonly failGroupId?: string | undefined;
    readonly stillCurrent?: boolean | undefined;
  }) =>
    ({
      admins: {
        current: {
          currentMemberEnvelopes: {
            envelopes: [{ userId: "admin-1", userKeyEpoch: 1 }],
          },
        },
        policy: { projection: [{ role: "admin", userId: "admin-1" }] },
      },
      descriptor: {
        adminGroupId: "admins",
        groupHeads: [
          { principalId: "admins" },
          { principalId: "members" },
          { principalId: "editors" },
        ],
        memberGroupId: "members",
      },
      readGroup: async (groupId: string) => {
        if (groupId === options.failGroupId) {
          throw new Error("group read failed");
        }
        return {
          current: {
            currentMemberEnvelopes: {
              envelopes: [{ userId: "bob", userKeyEpoch: 1 }],
            },
          },
        };
      },
      stillCurrent: () => options.stillCurrent ?? true,
    }) as unknown as Awaited<
      ReturnType<typeof loadCurrentOrganizationAuthority>
    >;

  // A. Initial scan with an unreadable group MUST report `failed`, never `up_to_date`.
  const unreadableInitial = await rotateStaleSharedOrganizationGroups({
    hooks: {
      readGroups: (groupIds) =>
        readOrganizationGroupEnvelopesReadOnly({
          groupIds,
          loadAuthority: async () => makeAuthority({ failGroupId: "editors" }),
          organizationId: "org-shared",
          runtime: workflowInput,
          signerUserId: "admin-1",
          stillCurrent: () => true,
        }),
      resolveMemberEpochs: async () =>
        new Map([
          ["admin-1", 1],
          ["bob", 1],
        ]),
      rotateGroup: async () => ({}),
    },
    organizationId: "org-shared",
    runtime,
    stillCurrent: () => true,
  });
  expect(unreadableInitial).toEqual({
    failedGroupIds: ["editors"],
    status: "failed",
  });

  // B. Retry recheck hitting superseded authority MUST retry and report `failed`
  //    (NEVER fail open as `already_current` / `up_to_date`).
  let supersededRechecks = 0;
  const supersededRetry = await rotateStaleSharedOrganizationGroups({
    hooks: {
      readGroups: (groupIds) => {
        const isRecheck = Boolean(groupIds);
        if (isRecheck) supersededRechecks += 1;
        return readOrganizationGroupEnvelopesReadOnly({
          groupIds,
          loadAuthority: async () =>
            makeAuthority({ stillCurrent: !isRecheck }),
          organizationId: "org-shared",
          runtime: workflowInput,
          signerUserId: "admin-1",
          stillCurrent: () => true,
        });
      },
      resolveMemberEpochs: async () => new Map([["bob", 2]]),
      rotateGroup: async () => {
        throw new ProjectionDependencyUnavailableError("head moved");
      },
    },
    organizationId: "org-shared",
    runtime,
    stillCurrent: () => true,
  });
  expect(supersededRechecks).toBe(4); // 2 retries x 2 stale groups (members, editors)
  expect(supersededRetry).toEqual({
    failedGroupIds: ["members", "editors"],
    status: "failed",
  });

  // C. Retry recheck where real reader drops an unreadable group MUST report `failed`.
  const unreadableRetry = await rotateStaleSharedOrganizationGroups({
    hooks: {
      readGroups: (groupIds) =>
        readOrganizationGroupEnvelopesReadOnly({
          groupIds,
          loadAuthority: async () =>
            makeAuthority({ failGroupId: groupIds ? "editors" : undefined }),
          organizationId: "org-shared",
          runtime: workflowInput,
          signerUserId: "admin-1",
          stillCurrent: () => true,
        }),
      resolveMemberEpochs: async () => new Map([["bob", 2]]),
      rotateGroup: async (groupId) => {
        if (groupId === "editors") {
          throw new ProjectionDependencyUnavailableError("head moved");
        }
        return {};
      },
    },
    organizationId: "org-shared",
    runtime,
    stillCurrent: () => true,
  });
  expect(unreadableRetry).toEqual({
    failedGroupIds: ["editors"],
    lastReadModelCursor: undefined,
    rotatedGroupIds: ["members"],
    status: "rotated",
  });
});

test("createSharedOrgRotationPorts gates memberships refresh on personal/paused/admin/session and logs load errors", async () => {
  const { logged, runtime, workflowInput } = createRealReaderRuntime();
  let generation = 1;
  const mutableRuntime = {
    ...runtime,
    get sessionGeneration() {
      return generation;
    },
    workflowInput: () => workflowInput,
  } as unknown as InternalRuntime;
  const scheduled: string[] = [];
  const staleGate = Promise.withResolvers<void>();
  const ports = createSharedOrgRotationPorts(
    mutableRuntime,
    () => ({}) as OrganizationReadModelCoordinator,
    {
      loadLocalDirectory: async ({ organizationId }) => {
        if (organizationId === "org-error") {
          throw new Error("sqlite read error");
        }
        if (organizationId === "org-stale-session") {
          await staleGate.promise;
        }
        return {
          directory: {
            currentUser: {
              isOrgAdmin:
                organizationId === "org-admin" ||
                organizationId === "org-stale-session",
            },
          },
        } as unknown as OrganizationDirectoryAndGroups;
      },
      scheduleRotation: async ({ organizationId }) => {
        scheduled.push(organizationId);
      },
    },
  );
  const makeMembership = (
    organizationId: string,
    overrides?: { isPersonalOrganizationOwner?: boolean; syncPaused?: boolean },
  ) =>
    ({
      isPersonalOrganizationOwner:
        overrides?.isPersonalOrganizationOwner ?? false,
      organizationId,
      syncPaused: overrides?.syncPaused ?? false,
    }) as Parameters<typeof ports.onMembershipsRefreshed>[0][number];

  ports.onMembershipsRefreshed([
    makeMembership("org-personal", { isPersonalOrganizationOwner: true }),
    makeMembership("org-paused", { syncPaused: true }),
    makeMembership("org-member"),
    makeMembership("org-error"),
    makeMembership("org-admin"),
    makeMembership("org-stale-session"),
  ]);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(scheduled).toEqual(["org-admin"]);
  expect(logged).toHaveLength(1);

  // Advancing sessionGeneration before org-stale-session resolves suppresses scheduling.
  generation = 2;
  staleGate.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(scheduled).toEqual(["org-admin"]);
});
