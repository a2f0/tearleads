import { afterEach, expect, test } from "bun:test";
import {
  computeAccessManifestBundleDigest,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
  verifyContainerAccessManifest,
} from "@tearleads/crypto";
import {
  createContainerWriterProjectionFixture,
  createTestExecSql,
} from "@tearleads/test-utils";
import { toServedAccessManifestBundle } from "@tearleads/validators/util";
import { createTestTrustedUserIdentityResolver } from "../../../../../test/helpers/data/trustedUserIdentity";
import { createSyntheticUserEncryptionKeyTarget } from "../../../../../test/helpers/data/userEncryptionKeyFixtures";
import { verifyContainerWriterProjection } from "../../../../data/keyingProjectionVerification/container/containerProjectionVerification";
import { openPrincipalPolicyBundleReader } from "../../../../data/persistence/principalPolicy/principalPolicyBundleRepository";
import { acknowledgedAuthoredBundle } from "../../../../data/persistence/verifiedCitations/authoredBundleCitation";
import { containerWriterProjectionFromSharePlan } from "../rekey/rekeyProjection";
import { buildMaterializedContainerSharePlan } from "./shareMaterialization";

const closers: Array<() => void> = [];
const originalLocaleCompare = String.prototype.localeCompare;

afterEach(() => {
  String.prototype.localeCompare = originalLocaleCompare;
  for (const close of closers.splice(0)) close();
});

async function makeUser(userId: string) {
  const signing = generateSigningSeedAndKeyPair();
  const kem = generateKemSeedAndKeyPair();
  const signingKeyFingerprint = await toFingerprint(signing.signingPublicKey);
  return {
    resolver: createTestTrustedUserIdentityResolver({
      encapsulationPublicKey: kem.publicKey,
      signingKeyFingerprint,
      signingPublicKey: signing.signingPublicKey,
      userId,
    }),
    kem,
    signing,
    signingKeyFingerprint,
    userId,
  };
}

test("share planning and speculative projections use canonical code-unit ordering under Danish localeCompare", async () => {
  const userFfId = "ff000000-0000-4000-8000-000000000001";
  const userAaId = "aa000000-0000-4000-8000-000000000002";
  // Confirm ICU da-DK sorts "aa..." after "ff...", opposite of UTF-16 code units.
  expect(
    originalLocaleCompare.call(`user:${userAaId}`, `user:${userFfId}`, "da-DK"),
  ).toBeGreaterThan(0);

  const organizationId = "550e8400-e29b-41d4-a716-446655440800";
  const containerId = "550e8400-e29b-41d4-a716-446655440801";
  const alice = await makeUser(userFfId);
  const bob = await makeUser(userAaId);

  const resolvers = new Map([
    [alice.userId, alice.resolver],
    [bob.userId, bob.resolver],
  ]);
  const resolveProjectionUserKey = Object.assign(
    async (userId: string) => resolvers.get(userId)?.(userId) ?? null,
    {
      userDeviceChain: async (
        identity: Parameters<
          NonNullable<typeof alice.resolver.userDeviceChain>
        >[0],
      ) => resolvers.get(identity.userId)?.userDeviceChain?.(identity) ?? null,
    },
  );

  const { close, execSql } = await createTestExecSql("share-locale-invariance");
  closers.push(close);

  const rootProjection = await createContainerWriterProjectionFixture({
    containerId,
    encapsulationPublicKey: alice.kem.publicKey,
    organizationId,
    signerKeyFingerprint: alice.signingKeyFingerprint,
    signerPrivateKey: alice.signing.signingPrivateKey,
    userId: alice.userId,
  });

  String.prototype.localeCompare = function (
    this: string,
    compareString: string,
    locales?: Intl.LocalesArgument,
    options?: Intl.CollatorOptions,
  ) {
    return originalLocaleCompare.call(
      this,
      compareString,
      locales ?? "da-DK",
      options,
    );
  };

  const shared = await buildMaterializedContainerSharePlan({
    accessLevel: "read",
    author: {
      organizationId,
      signerDeviceId: "alice-dk-device",
      signerKeyFingerprint: alice.signingKeyFingerprint,
      signerPrivateKey: alice.signing.signingPrivateKey,
      signerUserId: alice.userId,
    },
    eventId: "share-dk-event",
    execSql,
    previousProjection: rootProjection,
    recipient: {
      subjectId: bob.userId,
      subjectType: "user",
      userEncryptionKey: await createSyntheticUserEncryptionKeyTarget({
        publicKey: bob.kem.publicKey,
        userId: bob.userId,
      }),
    },
    resolveProjectionUserKey,
    signedAt: "2026-04-27T00:00:01.000Z",
    targetSecretKey: alice.kem.secretKey,
  });

  expect(
    shared.plan.state.directGrants.map((grant) => grant.subjectId),
  ).toEqual([userAaId, userFfId]);

  const prevLeaf = rootProjection.path.at(-1);
  if (!prevLeaf) throw new Error("Expected root leaf");
  const verifiedPrev = await verifyContainerAccessManifest({
    event: prevLeaf.event as never,
    expectedManifestHash: prevLeaf.manifestHash,
    manifest: prevLeaf.manifest as never,
    previousManifest: null,
  });
  expect(verifiedPrev.ok).toBe(true);
  if (!verifiedPrev.ok) throw verifiedPrev.error;

  const verifiedNext = await verifyContainerAccessManifest({
    event: {
      body: shared.plan.body,
      event: shared.plan.event,
      eventHash: shared.plan.eventHash,
    } as never,
    expectedManifestHash: shared.plan.manifestHash,
    manifest: shared.plan.manifest,
    previousContainerPath: [verifiedPrev.value],
    previousManifest: verifiedPrev.value,
  });
  expect(verifiedNext.ok).toBe(true);
  if (!verifiedNext.ok) throw verifiedNext.error;

  const apiServedDigest = await computeAccessManifestBundleDigest(
    toServedAccessManifestBundle({
      event: {
        body: shared.plan.body as never,
        event: { ...shared.plan.event },
        eventHash: shared.plan.eventHash,
      },
      manifest: { ...verifiedNext.value.manifest },
      manifestHash: verifiedNext.value.manifestHash,
      state: { ...verifiedNext.value.state },
    }),
  );
  expect(apiServedDigest).not.toBeNull();
  if (!apiServedDigest) throw new Error("Expected API served digest");
  expect(
    await acknowledgedAuthoredBundle(shared.plan, apiServedDigest),
  ).not.toBeNull();

  const speculativeProjection = await containerWriterProjectionFromSharePlan({
    plan: shared.plan,
    previousProjection: rootProjection,
  });
  await expect(
    verifyContainerWriterProjection({
      execSql,
      openPrincipalPolicyBundleReader,
      persistVerificationCheckpoints: false,
      projection: speculativeProjection,
      resolveUserKey: resolveProjectionUserKey,
    }),
  ).resolves.toHaveLength(1);
});
