import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  containerKeyEpochs,
  containerKeyWraps,
} from "@tearleads/api-shared/schema";
import {
  computeContainerKekMaterialId,
  deriveUserRecipientKeyEpochId,
  generateKemSeedAndKeyPair,
  unwrapDek,
  wrapDekForRecipients,
} from "@tearleads/crypto";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  CONTAINER_KEK_LOG_PRINCIPAL_SCOPE_LIMIT,
  CONTAINER_KEK_WRAPS_PER_EPOCH_LIMIT,
} from "@tearleads/validators/util";
import {
  listContainerKeyWrapsByEpochId,
  toContainerKeyWrap,
} from "./containerKekStore";

function principalId(index: number): string {
  return `10000000-0000-4000-8000-${index.toString().padStart(12, "0")}`;
}

test("direct recovery survives principal and envelope caps", async () => {
  const containerId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const userKeys = generateKemSeedAndKeyPair();
  const keyMaterial = crypto.getRandomValues(new Uint8Array(32));
  const containerKeyEpochId = await computeContainerKekMaterialId({
    containerId,
    keyEpoch: 1,
    keyMaterial,
  });
  const manifestHash = `manifest:${crypto.randomUUID()}`;

  await db.insert(containerKeyEpochs).values({
    id: containerKeyEpochId,
    containerId,
    keyEpoch: 1,
    accessManifestHash: manifestHash,
    createdByEventHash: `event:${crypto.randomUUID()}`,
    createdByManifestHash: manifestHash,
  });

  const authorizedPrincipals = Array.from(
    { length: CONTAINER_KEK_LOG_PRINCIPAL_SCOPE_LIMIT },
    (_, index) => ({
      principalId: principalId(index),
      principalType: "group" as const,
    }),
  );
  // This last principal sorts before every in-scope id. If it entered the SQL
  // predicate, it would consume one of the bounded response's group slots.
  const beyondPrincipalId = "00000000-0000-4000-8000-000000000000";
  authorizedPrincipals.push({
    principalId: beyondPrincipalId,
    principalType: "group",
  });

  const [recipient] = await wrapDekForRecipients(keyMaterial, [
    userKeys.publicKey,
  ]);
  if (!recipient) throw new Error("expected a wrapped direct recipient key");
  await db.insert(containerKeyWraps).values([
    ...authorizedPrincipals.map(({ principalId: recipientId }) => ({
      containerKeyEpochId,
      recipientKind: "group" as const,
      recipientId,
      recipientKeyEpochId: `group:${recipientId}:epoch:1`,
      recipientKeyFingerprint: "0".repeat(64),
      kemCipherText: "AAAA",
      wrappedKey: "AAAA",
      wrapManifestHash: manifestHash,
    })),
    {
      containerKeyEpochId,
      recipientKind: "user",
      recipientId: userId,
      recipientKeyEpochId: deriveUserRecipientKeyEpochId({
        userId,
        userDeviceStateHash: "0".repeat(64),
        userKeyEpoch: 1,
      }),
      recipientKeyFingerprint: recipient.keyFingerprint,
      kemCipherText: bytesToBase64(recipient.kemCipherText),
      wrappedKey: bytesToBase64(recipient.wrappedKey),
      wrapManifestHash: manifestHash,
    },
  ]);

  const served =
    (
      await listContainerKeyWrapsByEpochId([containerKeyEpochId], db, {
        authorizedPrincipals,
        parentContainerIds: [],
        userId,
      })
    ).get(containerKeyEpochId) ?? [];

  expect(served).toHaveLength(CONTAINER_KEK_WRAPS_PER_EPOCH_LIMIT);
  // The principal-scope cut is real, while the direct-user clause remains
  // independent of it and ranks first under the per-epoch envelope quota.
  expect(
    served.some(
      (wrap) =>
        wrap.recipientKind === "group" &&
        wrap.recipientId === beyondPrincipalId,
    ),
  ).toBe(false);
  expect(
    served.filter(
      (wrap) => wrap.recipientKind === "user" && wrap.recipientId === userId,
    ),
  ).toHaveLength(1);

  const directWrap = served
    .map(toContainerKeyWrap)
    .find(
      (wrap) => wrap.recipientKind === "user" && wrap.recipientId === userId,
    );
  expect(directWrap).toBeDefined();
  if (!directWrap) throw new Error("expected direct user wrap");
  const recovered = await unwrapDek(
    [
      {
        kemCipherText: base64ToBytes(directWrap.kemCipherText),
        keyFingerprint: directWrap.recipientKeyFingerprint,
        wrappedKey: base64ToBytes(directWrap.wrappedKey),
      },
    ],
    userKeys.secretKey,
  );
  expect(recovered).toEqual(keyMaterial);
  expect(
    await computeContainerKekMaterialId({
      containerId,
      keyEpoch: 1,
      keyMaterial: recovered,
    }),
  ).toBe(containerKeyEpochId);
});
