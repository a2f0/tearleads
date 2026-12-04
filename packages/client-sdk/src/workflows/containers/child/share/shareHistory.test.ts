import { expect, test } from "bun:test";
import {
  type AccessEvent,
  type ContainerKeyEpoch,
  type ContainerKeyWrap,
  type ContainerUserRecipientKey,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  type KeyingCanonicalJson,
  type VerifiedContainerAccessManifest,
  verifyContainerAccessManifest,
  verifyContainerKekState,
  verifySignedAccessEvent,
} from "@tearleads/crypto";
import {
  asContainerMutationFixture,
  createTestExecSql,
} from "@tearleads/test-utils";
import {
  type ContainerMutationRequest,
  ContainerMutationRequestSchema,
} from "@tearleads/validators/request";
import type {
  ContainerMutationResponse,
  ContainerWriterProjectionResponse,
} from "@tearleads/validators/response";
import {
  createMutationResponseFromRequest,
  createParentProjection,
  createParentProjectionUserKeyResolver,
  SIGNED_AT,
} from "../../../../../test/helpers/data/containerFixtures";
import { createTestTrustedUserIdentityResolver } from "../../../../../test/helpers/data/trustedUserIdentity";
import { createContainerMutationServiceFixture } from "../../../../../test/helpers/workflows/containerMutationServiceFixture";
import { containerManifestRef } from "../../../../data/containers/shared/projection";
import { shareManifestHistory } from "./sharePlanCore";

test("repeated shares submit every same-container manifest needed by retained wraps", async () => {
  const parent = await createParentProjection();
  const initialManifest = parent.projection.path[0];
  if (!initialManifest) {
    throw new Error("Expected initial container manifest");
  }
  const initialVerifiedManifest =
    initialManifest as unknown as VerifiedContainerAccessManifest;
  const verifiedByHash = new Map<string, VerifiedContainerAccessManifest>([
    [initialManifest.manifestHash, initialVerifiedManifest],
  ]);
  let currentManifest = initialVerifiedManifest;
  const requests: ContainerMutationRequest[] = [];
  let projection: ContainerWriterProjectionResponse = parent.projection;
  const parentResolver = createParentProjectionUserKeyResolver(parent);
  const recipientResolvers = new Map<
    string,
    ReturnType<typeof createTestTrustedUserIdentityResolver>
  >();
  const resolveProjectionUserKey = Object.assign(
    async (userId: string) =>
      (await parentResolver(userId)) ??
      (await recipientResolvers.get(userId)?.(userId)) ??
      null,
    {
      userDeviceChain: async (
        identity: Parameters<
          NonNullable<typeof parentResolver.userDeviceChain>
        >[0],
      ) =>
        (await parentResolver.userDeviceChain?.(identity)) ??
        (await recipientResolvers
          .get(identity.userId)
          ?.userDeviceChain?.(identity)) ??
        null,
    },
  );
  const { close, execSql } = await createTestExecSql(
    "container-repeated-share-history",
  );

  try {
    const shareContainer = async (
      _containerId: string,
      request: ContainerMutationRequest,
    ): Promise<ContainerMutationResponse> => {
      requests.push(request);
      const verifiedEvent = await verifySignedAccessEvent({
        body: request.body as KeyingCanonicalJson,
        event: request.event as unknown as AccessEvent,
        signerPublicKey: parent.signingPublicKey,
      });
      if (!verifiedEvent.ok) {
        throw verifiedEvent.error;
      }
      const verifiedManifest = await verifyContainerAccessManifest({
        event: verifiedEvent.value,
        expectedManifestHash: request.expectedManifestHash,
        previousContainerPath: [currentManifest],
        previousManifest: currentManifest,
      });
      if (!verifiedManifest.ok) {
        throw verifiedManifest.error;
      }
      const history = (request.containerManifestHistoryRefs ?? []).map(
        (bundle) => {
          const verified = verifiedByHash.get(bundle.manifestHash);
          if (!verified) {
            throw new Error(
              `Unverified manifest history ${bundle.manifestHash}`,
            );
          }
          return verified;
        },
      );
      const verifiedKek = await verifyContainerKekState({
        containerManifest: verifiedManifest.value,
        containerManifestHistory: history,
        keyEpoch: request.keyEpoch as unknown as ContainerKeyEpoch,
        userRecipientKeys:
          request.userRecipientKeys as unknown as ContainerUserRecipientKey[],
        wraps: request.wraps as unknown as ContainerKeyWrap[],
      });
      if (!verifiedKek.ok) {
        throw verifiedKek.error;
      }
      currentManifest = verifiedManifest.value;
      verifiedByHash.set(currentManifest.manifestHash, currentManifest);
      return createMutationResponseFromRequest(request);
    };
    const apiClient = {
      reciteContainer: async () => null,
      getContainerWriterProjection: async () => projection,
      shareContainer,
    };

    for (const [index, recipientUserId] of ["user-2", "user-3"].entries()) {
      const recipient = generateKemSeedAndKeyPair();
      recipientResolvers.set(
        recipientUserId,
        createTestTrustedUserIdentityResolver({
          encapsulationPublicKey: recipient.publicKey,
          signingKeyFingerprint: "recipient-signing-fingerprint",
          signingPublicKey: generateSigningSeedAndKeyPair().signingPublicKey,
          userId: recipientUserId,
        }),
      );
      const shared = await createContainerMutationServiceFixture({
        reportSecurityIncident: async () => {},
        api: apiClient,
        execSql,
        resolveTrustedUserIdentity: resolveProjectionUserKey,
        encapsulationSecretKey: parent.secretKey,
      }).shareRemoteContainer({
        accessLevel: "read",
        author: parent.author,
        containerId: parent.projection.containerId,
        previousProjection: projection,
        recipientUserId,
        resolveProjectionUserKey,
        signedAt: SIGNED_AT,
      });
      if (!shared) {
        throw new Error(`Expected share result ${index + 1}`);
      }
      projection = {
        policyEvidence: {
          organization: null,
          organizationPayloads: [],
          groups: [],
        },
        containerId: shared.response.containerId,
        organizationId: shared.response.organizationId,
        path: [asContainerMutationFixture(shared.response).accessManifest],
        containerKeks: [
          asContainerMutationFixture(shared.response).containerKek,
        ],
      };
    }

    expect(requests).toHaveLength(2);
    const firstRequest = requests[0];
    const secondRequest = requests[1];
    if (!firstRequest || !secondRequest) {
      throw new Error("Expected two share requests");
    }
    expect(
      secondRequest.containerManifestHistoryRefs?.map(
        (bundle) => bundle.manifestHash,
      ),
    ).toEqual([
      firstRequest.expectedManifestHash,
      initialManifest.manifestHash,
    ]);
  } finally {
    close();
  }
});

test("shareManifestHistory excludes prior KEK epochs so rotations never overflow MAX_CONTAINER_MANIFEST_HISTORY_REFS", async () => {
  const parent = await createParentProjection();
  const targetManifest = parent.projection.path[0];
  const targetKek = parent.projection.containerKeks[0];
  if (!targetManifest || !targetKek) {
    throw new Error("Expected target manifest and KEK");
  }

  const priorEpochHistory = Array.from({ length: 4096 }, (_, index) => ({
    ...targetManifest,
    manifestHash: index.toString(16).padStart(64, "0"),
    state: {
      ...targetManifest.state,
      containerKeyEpochId: `old-kek-epoch-${index + 1}`,
      epoch: index + 1,
    },
  }));

  const history = shareManifestHistory({
    containerId: parent.projection.containerId,
    targetKek: {
      ...targetKek,
      containerManifestHistory: priorEpochHistory,
    },
    targetManifest,
  });
  expect(history.map((entry) => entry.manifestHash)).toEqual([
    targetManifest.manifestHash,
  ]);
  expect(
    ContainerMutationRequestSchema.safeParse({
      body: { eventType: "container.grant" },
      containerManifestHistoryRefs: history.map(containerManifestRef),
      event: { eventType: "container.grant" },
      expectedManifestHash: targetManifest.manifestHash,
      keyEpoch: targetKek.keyEpoch,
      keyring: null,
      predecessorBridge: null,
      principalPolicyRefs: [],
      wraps: [],
    }).success,
  ).toBe(true);
});
