import { expect, test } from "bun:test";
import {
  authorUserDeviceState,
  createUserKeyEpochSecret,
  deviceSignerName,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  generateUserDeviceKeys,
  organizationReplacementSigningBytes,
  sign,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type { CreateOrganizationResponse } from "@tearleads/validators/response";
import { verifyOrganizationReplacementResponse } from "./organizationReplacementVerification";

async function createDeviceReplacementFixture() {
  const userId = crypto.randomUUID();
  const rootSigning = generateSigningSeedAndKeyPair();
  const rootRecovery = generateKemSeedAndKeyPair();
  const device = generateUserDeviceKeys();
  const deviceFp = await toFingerprint(device.signingKeyPair.signingPublicKey);
  const authored = await authorUserDeviceState({
    addDevices: [
      {
        deviceId: device.deviceId,
        encapsulationPublicKey: device.encapsulationKeyPair.publicKey,
        descriptor: null,
        label: "Laptop",
        signingPublicKey: device.signingKeyPair.signingPublicKey,
      },
    ],
    identity: {
      rootRecoveryPublicKey: rootRecovery.publicKey,
      rootSigningPublicKey: rootSigning.signingPublicKey,
      userId,
    },
    keyEpochSecrets: [createUserKeyEpochSecret()],
    progress: null,
    removeDeviceIds: [],
    signedAt: "2026-10-01T00:00:00.000Z",
    signer: { kind: "root", signingPrivateKey: rootSigning.signingPrivateKey },
  });
  const stateHash = authored.progress.stateHashes.at(-1);
  if (!stateHash) throw new Error("expected stateHash");
  const organizationId = crypto.randomUUID();
  const replacesOrganizationId = crypto.randomUUID();
  const rootContainerId = crypto.randomUUID();
  const rootManifestHash = "d".repeat(64);
  const rootMetadataDocumentId = crypto.randomUUID();
  const payload = {
    adminGroupId: crypto.randomUUID(),
    adminGroupStateHash: "a".repeat(64),
    memberGroupId: crypto.randomUUID(),
    memberGroupStateHash: "b".repeat(64),
    organizationId,
    organizationStateHash: "c".repeat(64),
    replacesOrganizationId,
    rootContainerId,
    rootManifestHash,
    rootMetadataDocumentId,
    signerDeviceId: deviceSignerName({
      deviceId: device.deviceId,
      stateHash,
    }),
    signerKeyFingerprint: deviceFp,
    userId,
  };
  const authorization = {
    ...payload,
    signature: bytesToBase64(
      sign(
        organizationReplacementSigningBytes(payload),
        device.signingKeyPair.signingPrivateKey,
      ),
    ),
  };
  const response = {
    organizationId,
    replacementAuthorization: authorization,
    rootContainerId,
    rootMetadataAccessEpoch: 1,
    rootMetadataAccessStateHash: rootManifestHash,
    rootMetadataDocumentId,
    userId,
  } as unknown as CreateOrganizationResponse;
  return {
    authorization,
    device,
    deviceFp,
    payload,
    progress: authored.progress,
    replacesOrganizationId,
    response,
    rootRecovery,
    rootSigning,
    stateHash,
    userId,
  };
}

test("verifyOrganizationReplacementResponse accepts device-signed replacement and rejects missing trust domain or bad signer", async () => {
  const f = await createDeviceReplacementFixture();
  const userDeviceChain = async () => f.progress;

  const verified = await verifyOrganizationReplacementResponse({
    encapsulationPublicKey: f.rootRecovery.publicKey,
    identityTrustDomain: "https://api.example.test",
    replacesOrganizationId: f.replacesOrganizationId,
    response: f.response,
    signingPublicKey: f.rootSigning.signingPublicKey,
    userDeviceChain,
    userId: f.userId,
  });
  expect(verified.organizationId).toBe(f.authorization.organizationId);

  // Missing identityTrustDomain throws missing_dependency (never uses empty string)
  await expect(
    verifyOrganizationReplacementResponse({
      encapsulationPublicKey: f.rootRecovery.publicKey,
      replacesOrganizationId: f.replacesOrganizationId,
      response: f.response,
      signingPublicKey: f.rootSigning.signingPublicKey,
      userDeviceChain,
      userId: f.userId,
    }),
  ).rejects.toMatchObject({ code: "missing_dependency" });

  // Wrong device citation throws signer_mismatch
  const badPayload = {
    ...f.payload,
    signerDeviceId: deviceSignerName({
      deviceId: crypto.randomUUID(),
      stateHash: f.stateHash,
    }),
  };
  const badCitation = {
    ...badPayload,
    signature: bytesToBase64(
      sign(
        organizationReplacementSigningBytes(badPayload),
        f.device.signingKeyPair.signingPrivateKey,
      ),
    ),
  };
  await expect(
    verifyOrganizationReplacementResponse({
      encapsulationPublicKey: f.rootRecovery.publicKey,
      identityTrustDomain: "https://api.example.test",
      replacesOrganizationId: f.replacesOrganizationId,
      response: { ...f.response, replacementAuthorization: badCitation },
      signingPublicKey: f.rootSigning.signingPublicKey,
      userDeviceChain,
      userId: f.userId,
    }),
  ).rejects.toMatchObject({ code: "signer_mismatch" });
});
