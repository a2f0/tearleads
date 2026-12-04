import { expect, test } from "bun:test";
import { generateKemSeedAndKeyPair } from "@tearleads/crypto";
import { createMockApiClient, createTestExecSql } from "@tearleads/test-utils";
import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import { createAuthor } from "../../../../test/helpers/data/containerFixtures";
import {
  buildInitialGroupPolicyRequest,
  readTestGroupName,
} from "../../../../test/helpers/data/groupMetadata";
import { createSuccessorGroupPolicyBundle } from "../../../../test/helpers/data/groupPolicyFixtures";
import {
  organizationPolicyBundleFromInitialRequest,
  policyBundleFromInitialRequest,
  principalPolicyHead,
} from "../../../../test/helpers/data/principalPolicyFixtures";
import { createTestTrustedUserIdentity } from "../../../../test/helpers/data/trustedUserIdentity";
import { createSyntheticUserEncryptionKeyTarget } from "../../../../test/helpers/data/userEncryptionKeyFixtures";
import { KeyingCheckpointRepository } from "../../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import { PrincipalPolicyBundleRepository } from "../../../data/persistence/principalPolicy/principalPolicyBundleRepository";
import { buildInitialOrganizationPolicyRequest } from "../../../data/principals/organizationPolicyRequest";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import {
  GroupShareNameMismatchError,
  loadVerifiedGroupSharePrincipalPolicy,
} from "./sharePrincipalPolicy";

async function createDirectoryFixture(
  input: { includeTargetHead?: boolean; successor?: boolean } = {},
) {
  const { author, signingPublicKey } = await createAuthor({
    organizationId: "organization-1",
    userId: "signer-user-1",
  });
  const memberKem = generateKemSeedAndKeyPair();
  const buildGroup = (groupId: string, name: string) =>
    buildInitialGroupPolicyRequest({
      identityTrustDomain: "https://api.example.test",
      creatorEncapsulationKeyPair: memberKem,
      groupId,
      name,
      signerUserId: author.signerUserId,
      signingFingerprint: author.signerKeyFingerprint,
      signingKeyPair: {
        signingPrivateKey: author.signerPrivateKey,
        signingPublicKey,
      },
    });
  const initialAdmin = await buildGroup("admins-group", "Admins");
  const initialMember = await buildGroup("members-group", "Members");
  const initialTarget = await buildGroup("group-1", "Operators");
  const adminPolicy = await policyBundleFromInitialRequest(initialAdmin);
  const memberPolicy = await policyBundleFromInitialRequest(initialMember);
  const predecessor = await policyBundleFromInitialRequest(initialTarget);
  const targetPolicy = input.successor
    ? await createSuccessorGroupPolicyBundle({
        author,
        groupId: "group-1",
        groupKem: generateKemSeedAndKeyPair(),
        memberPublicKey: memberKem.publicKey,
        previousBundle: predecessor,
        signedAt: "2026-07-18T00:01:00.000Z",
        userId: author.signerUserId,
      })
    : predecessor;
  const organizationRequest = await buildInitialOrganizationPolicyRequest({
    identityTrustDomain: "https://api.example.test",
    adminGroupId: "admins-group",
    encapsulationPublicKey: memberKem.publicKey,
    groupHeads: [
      principalPolicyHead(adminPolicy),
      principalPolicyHead(memberPolicy),
      ...(input.includeTargetHead === false
        ? []
        : [principalPolicyHead(targetPolicy)]),
    ],
    memberGroupId: "members-group",
    organizationId: author.organizationId,
    signingKeyPair: {
      signingPrivateKey: author.signerPrivateKey,
      signingPublicKey,
    },
    userEncryptionKey: await createSyntheticUserEncryptionKeyTarget({
      publicKey: memberKem.publicKey,
      userId: author.signerUserId,
    }),
    userId: author.signerUserId,
  });
  const organizationPolicy = await organizationPolicyBundleFromInitialRequest(
    author.organizationId,
    organizationRequest,
  );
  const resolveTrustedUserIdentity = async (userId: string) =>
    userId === author.signerUserId
      ? createTestTrustedUserIdentity({
          encapsulationPublicKey: memberKem.publicKey,
          signingKeyFingerprint: author.signerKeyFingerprint,
          signingPublicKey,
          userId,
        })
      : null;
  const load = async (
    principalType: "group" | "organization",
    principalId: string,
    onTargetGet: () => void,
  ): Promise<PrincipalPolicyBundleResponse | null> => {
    if (principalType === "organization") {
      return organizationPolicy;
    }
    if (principalId === "admins-group") {
      return adminPolicy;
    }
    if (principalId === "members-group") {
      return memberPolicy;
    }
    onTargetGet();
    return targetPolicy;
  };
  return {
    load,
    organizationId: author.organizationId,
    predecessor,
    resolveTrustedUserIdentity,
    targetPolicy,
  };
}

test("reading a verified group share policy never replays a saved mutation", async () => {
  const sqlite = await createTestExecSql("group-share-read-only");
  const fixture = await createDirectoryFixture();
  let replays = 0;
  const apiClient = Object.assign(
    createMockApiClient({
      getCurrentPrincipalPolicy: (kind, id) => fixture.load(kind, id, () => {}),
    }),
    {
      recoverPendingPrincipalMutation: async () => {
        replays += 1;
        throw new Error("Reading policy must not submit a saved write");
      },
    },
  );
  try {
    const policy = await loadVerifiedGroupSharePrincipalPolicy({
      apiClient,
      execSql: sqlite.execSql,
      readEncryptedName: readTestGroupName,
      groupId: fixture.targetPolicy.currentState.principalId,
      organizationId: fixture.organizationId,
      resolveTrustedUserIdentity: fixture.resolveTrustedUserIdentity,
    });
    expect(policy.bundle).toEqual(fixture.targetPolicy);
    expect(replays).toBe(0);
  } finally {
    sqlite.close();
  }
});

test("expected group-head verification reuses an exact local bundle without a policy GET", async () => {
  const { close, execSql } = await createTestExecSql(
    "group-share-policy-exact-local",
  );
  try {
    const fixture = await createDirectoryFixture();
    await new PrincipalPolicyBundleRepository(
      execSql,
    ).savePrincipalPolicyBundle(fixture.targetPolicy, fixture.organizationId);
    let policyGetCount = 0;

    const verified = await loadVerifiedGroupSharePrincipalPolicy({
      readEncryptedName: readTestGroupName,
      apiClient: createMockApiClient({
        getCurrentPrincipalPolicy: (principalType, principalId) =>
          fixture.load(principalType, principalId, () => {
            policyGetCount += 1;
          }),
      }),
      execSql,
      expectedGroupHead: principalPolicyHead(fixture.targetPolicy),
      groupId: fixture.targetPolicy.currentState.principalId,
      organizationId: fixture.organizationId,
      resolveTrustedUserIdentity: fixture.resolveTrustedUserIdentity,
    });

    expect(verified.bundle).toEqual(fixture.targetPolicy);
    expect(policyGetCount).toBe(0);
  } finally {
    close();
  }
});

// The share picker labels groups from the organization read model, which a
// compromised server can relabel. The name the user chose is therefore checked
// against the name committed in the verified group policy, not the row.
test("a share fails closed when the chosen name is not the signed group name", async () => {
  const { close, execSql } = await createTestExecSql(
    "group-share-policy-name-mismatch",
  );
  try {
    const fixture = await createDirectoryFixture();
    const load = (expectedGroupName: string) =>
      loadVerifiedGroupSharePrincipalPolicy({
        readEncryptedName: readTestGroupName,
        apiClient: createMockApiClient({
          getCurrentPrincipalPolicy: (principalType, principalId) =>
            fixture.load(principalType, principalId, () => undefined),
        }),
        execSql,
        expectedGroupName,
        groupId: fixture.targetPolicy.currentState.principalId,
        organizationId: fixture.organizationId,
        resolveTrustedUserIdentity: fixture.resolveTrustedUserIdentity,
      });

    await expect(load("Executives")).rejects.toMatchObject({
      code: "object_mismatch",
      message: expect.stringContaining("group name"),
    });
    // Its own class, so a caller can tell this refusal from every other
    // object_mismatch and say what happened.
    await expect(load("Executives")).rejects.toBeInstanceOf(
      GroupShareNameMismatchError,
    );
    // A relabeled row carrying a bidi override or zero-width joiner would
    // canonicalize onto the signed name; the raw label is refused first.
    await expect(
      load(`Operators${String.fromCodePoint(0x202e)}`),
    ).rejects.toMatchObject({
      code: "object_mismatch",
      message: expect.stringContaining("control or format"),
    });
    await expect(
      load(`Oper${String.fromCodePoint(0x200d)}ators`),
    ).rejects.toMatchObject({
      code: "object_mismatch",
      message: expect.stringContaining("control or format"),
    });
    await expect(load("Operators\ud83d")).rejects.toMatchObject({
      code: "object_mismatch",
      message: expect.stringContaining("control or format"),
    });
    await expect(load("Operators")).resolves.toMatchObject({
      bundle: fixture.targetPolicy,
    });
  } finally {
    close();
  }
});

test("expected group-head verification fetches once when the local head is wrong", async () => {
  const { close, execSql } = await createTestExecSql(
    "group-share-policy-wrong-local",
  );
  try {
    const fixture = await createDirectoryFixture({ successor: true });
    await new PrincipalPolicyBundleRepository(
      execSql,
    ).savePrincipalPolicyBundle(fixture.predecessor, fixture.organizationId);
    let policyGetCount = 0;

    const verified = await loadVerifiedGroupSharePrincipalPolicy({
      readEncryptedName: readTestGroupName,
      apiClient: createMockApiClient({
        getCurrentPrincipalPolicy: (principalType, principalId) =>
          fixture.load(principalType, principalId, () => {
            policyGetCount += 1;
          }),
      }),
      execSql,
      expectedGroupHead: principalPolicyHead(fixture.targetPolicy),
      groupId: fixture.targetPolicy.currentState.principalId,
      organizationId: fixture.organizationId,
      resolveTrustedUserIdentity: fixture.resolveTrustedUserIdentity,
    });

    expect(verified.bundle).toEqual(fixture.targetPolicy);
    expect(policyGetCount).toBe(1);
  } finally {
    close();
  }
});

test("signed organization directory permits an exact cached group bundle", async () => {
  const { close, execSql } = await createTestExecSql(
    "group-share-policy-network-fresh",
  );
  try {
    const fixture = await createDirectoryFixture();
    await new PrincipalPolicyBundleRepository(
      execSql,
    ).savePrincipalPolicyBundle(fixture.targetPolicy, fixture.organizationId);
    let policyGetCount = 0;

    await loadVerifiedGroupSharePrincipalPolicy({
      readEncryptedName: readTestGroupName,
      apiClient: createMockApiClient({
        getCurrentPrincipalPolicy: (principalType, principalId) =>
          fixture.load(principalType, principalId, () => {
            policyGetCount += 1;
          }),
      }),
      execSql,
      groupId: fixture.targetPolicy.currentState.principalId,
      organizationId: fixture.organizationId,
      resolveTrustedUserIdentity: fixture.resolveTrustedUserIdentity,
    });

    expect(policyGetCount).toBe(0);
  } finally {
    close();
  }
});

test("a cold client rejects a stale group head served below the signed organization directory", async () => {
  const { close, execSql } = await createTestExecSql(
    "group-share-policy-signed-directory-stale",
  );
  try {
    const fixture = await createDirectoryFixture({ successor: true });

    await expect(
      loadVerifiedGroupSharePrincipalPolicy({
        readEncryptedName: readTestGroupName,
        apiClient: createMockApiClient({
          getCurrentPrincipalPolicy: (principalType, principalId) => {
            if (
              principalType === "group" &&
              principalId === fixture.targetPolicy.currentState.principalId
            ) {
              return Promise.resolve(fixture.predecessor);
            }
            return fixture.load(principalType, principalId, () => undefined);
          },
        }),
        execSql,
        groupId: fixture.targetPolicy.currentState.principalId,
        organizationId: fixture.organizationId,
        resolveTrustedUserIdentity: fixture.resolveTrustedUserIdentity,
      }),
    ).rejects.toThrow(
      "group policy does not match the signed organization directory",
    );
  } finally {
    close();
  }
});

test("a cold client rejects a deleted group replayed outside the signed organization directory", async () => {
  const { close, execSql } = await createTestExecSql(
    "group-share-policy-signed-directory-deleted",
  );
  try {
    const fixture = await createDirectoryFixture({ includeTargetHead: false });

    await expect(
      loadVerifiedGroupSharePrincipalPolicy({
        readEncryptedName: readTestGroupName,
        apiClient: createMockApiClient({
          getCurrentPrincipalPolicy: (principalType, principalId) =>
            fixture.load(principalType, principalId, () => undefined),
        }),
        execSql,
        groupId: fixture.targetPolicy.currentState.principalId,
        organizationId: fixture.organizationId,
        resolveTrustedUserIdentity: fixture.resolveTrustedUserIdentity,
      }),
    ).rejects.toThrow("absent from the signed organization directory");
  } finally {
    close();
  }
});

test("share policy verification rolls back retained policies after generation expiry", async () => {
  const database = await createTestExecSql(
    "group-share-policy-generation-expiry",
  );
  let transactionStarted = false;
  const guardedExecSql = (async (...args: Parameters<ExecSql>) => {
    const rows = await database.execSql(...args);
    if (args[0].trim().toUpperCase().startsWith("BEGIN")) {
      transactionStarted = true;
    }
    return rows;
  }) as ExecSql;

  try {
    const fixture = await createDirectoryFixture();
    await loadVerifiedGroupSharePrincipalPolicy({
      readEncryptedName: readTestGroupName,
      apiClient: createMockApiClient({
        getCurrentPrincipalPolicy: (principalType, principalId) =>
          fixture.load(principalType, principalId, () => undefined),
      }),
      execSql: guardedExecSql,
      groupId: fixture.targetPolicy.currentState.principalId,
      organizationId: fixture.organizationId,
      resolveTrustedUserIdentity: fixture.resolveTrustedUserIdentity,
      stillCurrent: () => !transactionStarted,
    });

    expect(transactionStarted).toBe(true);
    for (const [principalType, principalId] of [
      ["organization", fixture.organizationId],
      ["group", "admins-group"],
      ["group", fixture.targetPolicy.currentState.principalId],
    ] as const) {
      expect(
        await new KeyingCheckpointRepository(
          database.execSql,
        ).loadPrincipalPolicyCheckpoint(principalType, principalId),
      ).toBeNull();
    }
  } finally {
    database.close();
  }
});
