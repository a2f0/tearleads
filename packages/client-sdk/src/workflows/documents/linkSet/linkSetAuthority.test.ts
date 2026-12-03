import { expect, test } from "bun:test";
import {
  deriveUserRecipientKeyEpochId,
  toFingerprint,
} from "@tearleads/crypto";
import { createMockApiClient, createTestExecSql } from "@tearleads/test-utils";
import {
  createParentProjection,
  createParentProjectionUserKeyResolver,
} from "../../../../test/helpers/data/containerFixtures";
import {
  createResponse,
  writerProjectionEvidence,
} from "../../../../test/helpers/data/documentFixtures";
import { TEST_SYNTHETIC_USER_DEVICE_STATE_HASH } from "../../../../test/helpers/data/userEncryptionKeyFixtures";
import { createMaterializedSyncFixture } from "../../../../test/helpers/workflows/materializedSyncFixture";
import { createRemoteDocumentServiceFixture } from "../../../../test/helpers/workflows/remoteDocumentServiceFixture";
import { documentContainerProjections } from "../../../data/keyingProjectionVerification/document/documentContainerProjections";
import { buildMaterializedDocumentCreatePlan } from "../create";
import { buildMaterializedDocumentLinkSetMutationPlan } from "./index";
import { assertDocumentLinkAuthorAccess } from "./linkSetAuthority";

async function createFixture(
  accessLevel: "read" | "write",
  side: "source" | "target",
) {
  const database = await createTestExecSql(
    `link-authority-${side}-${accessLevel}`,
  );
  const source = await createMaterializedSyncFixture({ userId: "linker" });
  const linkerDeviceHead = {
    keyFingerprint: await toFingerprint(source.publicKey),
    userDeviceStateHash: TEST_SYNTHETIC_USER_DEVICE_STATE_HASH,
    userId: "linker",
    userKeyEpoch: 1,
  };
  const target = await createParentProjection({
    existingUserRecipient: {
      accessLevel,
      publicKey: source.publicKey,
      recipientKeyEpochId: deriveUserRecipientKeyEpochId(linkerDeviceHead),
      userDeviceHead: linkerDeviceHead,
      userId: "linker",
    },
  });
  const targetResolver = createParentProjectionUserKeyResolver(target);
  let writerProjection = source.writerProjection;
  let targetContainerProjection = target.projection;
  if (side === "source") {
    const created = await buildMaterializedDocumentCreatePlan({
      author: target.author,
      containerProjection: target.projection,
      targetSecretKey: target.secretKey,
      trustedLocalProjection: true,
    });
    const response = createResponse(created.plan);
    writerProjection = {
      policyEvidence: {
        organization: null,
        organizationPayloads: [],
        groups: [],
      },
      authorizingContainerPaths: [target.projection],
      contentKeyBundle: response.contentKeyBundle,
      ...writerProjectionEvidence([target.projection], []),
      documentId: response.id,
      documentKekTargets: response.documentKekTargets,
      documentManifest: response.accessManifest,
    };
    const ownContainer = documentContainerProjections(
      source.writerProjection,
    )[0];
    if (!ownContainer) throw new Error("Expected writable destination");
    targetContainerProjection = ownContainer;
  }
  return {
    close: database.close,
    input: {
      author: source.author,
      execSql: database.execSql,
      operation: "link" as const,
      resolveProjectionUserKey: Object.assign(
        (userId: string) =>
          userId === target.userId
            ? targetResolver(userId)
            : source.resolveProjectionUserKey(userId),
        {
          userDeviceChain: async (
            identity: Parameters<
              NonNullable<typeof targetResolver.userDeviceChain>
            >[0],
          ) =>
            identity.userId === target.userId
              ? (targetResolver.userDeviceChain?.(identity) ?? null)
              : (source.resolveProjectionUserKey.userDeviceChain?.(identity) ??
                null),
        },
      ),
      targetContainerProjection,
      targetSecretKey: source.secretKey,
      writerProjection,
    },
  };
}

async function expectRemoteRefusal(
  fixture: Awaited<ReturnType<typeof createFixture>>,
) {
  const failures: (number | null)[] = [];
  const input = fixture.input;
  const result = await createRemoteDocumentServiceFixture({
    api: createMockApiClient({
      getContainerWriterProjection: async () => input.targetContainerProjection,
      getDocumentWriterProjection: async () => input.writerProjection,
      linkDocument: async () => {
        throw new Error("Unauthorized link was submitted");
      },
    }),
    encapsulationSecretKey: input.targetSecretKey,
    execSql: input.execSql,
  }).relinkRemoteDocument({
    ...input,
    documentId: input.writerProjection.documentId,
    targetContainerId: input.targetContainerProjection.containerId,
    onFailure: (failure) => {
      failures.push(failure.status);
    },
  });
  expect(result).toBeNull();
  expect(failures).toEqual([403]);
}

for (const side of ["source", "target"] as const) {
  test.each(["read", "write"] as const)(
    `a document link checks the ${side}'s %s grant before signing`,
    async (accessLevel) => {
      const fixture = await createFixture(accessLevel, side);
      let preparations = 0;
      try {
        const result = buildMaterializedDocumentLinkSetMutationPlan({
          ...fixture.input,
          prepareBlobRewraps: async () => {
            preparations++;
            return [];
          },
        });
        if (accessLevel === "read") {
          await expect(result).rejects.toMatchObject({ code: "unauthorized" });
          expect(preparations).toBe(0);
          await expectRemoteRefusal(fixture);
        } else {
          expect((await result).plan.state.linkedContainerIds).toContain(
            fixture.input.targetContainerProjection.containerId,
          );
          expect(preparations).toBe(1);
        }
      } finally {
        fixture.close();
      }
    },
  );
}

test("unlinking refuses before signing when the author only has write access on the container being unlinked", async () => {
  const fixture = await createFixture("read", "source");
  try {
    // Document is linked in both the read-only source container and the
    // author's writable target container; unlinking the writable target leaves
    // only the read-only container, which cannot authorize the unlink.
    const readContainer =
      fixture.input.writerProjection.authorizingContainerPaths[0];
    if (!readContainer) throw new Error("Expected read-only linked container");
    const writableTarget = fixture.input.targetContainerProjection;
    const baseState = fixture.input.writerProjection.documentManifest
      .state as Record<string, unknown>;
    const multiContainerWriterProjection = {
      ...fixture.input.writerProjection,
      authorizingContainerPaths: [readContainer, writableTarget],
      documentManifest: {
        ...fixture.input.writerProjection.documentManifest,
        state: {
          ...baseState,
          linkedContainerIds: [
            readContainer.containerId,
            writableTarget.containerId,
          ].sort(),
        },
      },
    };
    expect(() =>
      assertDocumentLinkAuthorAccess({
        author: fixture.input.author,
        operation: "unlink",
        principalPolicies: [],
        targetContainerProjection: writableTarget,
        writerProjection: multiContainerWriterProjection,
      }),
    ).toThrow("remaining linked container");
  } finally {
    fixture.close();
  }
});
