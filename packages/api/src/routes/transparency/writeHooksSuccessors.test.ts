import { describe, expect, test } from "bun:test";
import {
  generateKemSeedAndKeyPair,
  generateUserDeviceKeys,
} from "@tearleads/crypto";
import { commitUserDeviceState } from "../../../test/helpers/api";
import {
  buildReciteRequest,
  createReciteScenario,
  postRecite,
} from "../../../test/helpers/containerRecite";
import {
  asVerifiedContainerManifest,
  registeredRootDocument,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { putGroupPolicy } from "../../../test/helpers/principalPolicy";
import { createProjectionWithAdminSigner } from "../../../test/helpers/principalState";
import {
  seedGroupPolicy,
  signGroupPolicyForActor,
} from "../../../test/helpers/principals/policyFixtures";
import { registeredUser } from "../../../test/helpers/registerUser";
import { buildHealedDocumentSyncRequest } from "../../../test/helpers/routes/writerProjectionFixtures";
import {
  buildHealedContentKeyBundle,
  postDocumentSync,
  shareAndRevokeRoot,
} from "../../../test/helpers/staleBundleHealKit";
import {
  expectChainedLeafKind,
  sequenceVerifyAllKindsAndLoadEntries,
} from "../../../test/helpers/transparency/writeHooks";
import { authorDeviceChange } from "../../../test/helpers/userDeviceChain";
import { withActiveTransparencyLogId } from "../../workflows/transparency/activeLog";
import { provisionTestTransparencyLog } from "../../workflows/transparency/sequencerWitness.testFixtures";

async function rotateDocumentDekViaSync() {
  const { created, owner, root } = await registeredRootDocument();
  const revoked = await shareAndRevokeRoot({ owner, root });
  const contentKeyBundle = await buildHealedContentKeyBundle({
    created,
    owner,
    revokedKek: revoked.revokedKek,
    revokedManifestHash: revoked.revokedManifest.manifestHash,
  });
  const sync = await buildHealedDocumentSyncRequest({
    contentKeyBundle,
    created,
    owner,
    revokedKek: revoked.revokedKek,
    revokedManifest: revoked.revokedManifest,
  });
  const res = await postDocumentSync(owner, created.id, sync.request);
  expect(res.status, await res.clone().text()).toBe(200);
  return {
    syncDocId: created.id,
    syncOrgId: asVerifiedContainerManifest(root.bundle).state.organizationId,
  };
}

describe("Gate 2 successor write-path transparency hooks", () => {
  test("chains container.recite, principal policy v2, device state v2, and sync DEK rotation with zero quarantines", async () => {
    const provisioned = await provisionTestTransparencyLog({
      prefix: "hooks-succ",
    });

    const ids = await withActiveTransparencyLogId(
      provisioned.logId,
      async () => {
        const recite = await createReciteScenario();
        const reciteRes = await postRecite(
          recite.child.containerId,
          recite.owner,
          await buildReciteRequest({
            path: [recite.root.bundle, recite.child.accessManifest],
            signer: recite.owner,
          }),
        );
        expect(reciteRes.status, await reciteRes.clone().text()).toBe(200);

        const policyActor = await registeredUser();
        const principalKem = generateKemSeedAndKeyPair();
        const projection = await createProjectionWithAdminSigner(
          policyActor.userId,
          [{ userId: policyActor.userId }],
        );
        const initialPolicy = await seedGroupPolicy({
          actor: policyActor,
          principalKem,
          projection,
        });
        const v2Put = await putGroupPolicy({
          actor: policyActor,
          organizationId: initialPolicy.organizationId,
          principalId: initialPolicy.principalId,
          signedState: await signGroupPolicyForActor({
            actor: policyActor,
            prevStateHash: initialPolicy.head.stateHash,
            principalId: initialPolicy.principalId,
            principalKem,
            projection,
            signedAt: "2026-12-29T12:05:00.000Z",
            version: 2,
          }),
        });
        expect(v2Put.status, await v2Put.clone().text()).toBe(200);

        const v2Device = await authorDeviceChange(policyActor, {
          add: generateUserDeviceKeys(),
          signedAt: "2026-12-29T12:06:00.000Z",
        });
        const v2DeviceRes = await commitUserDeviceState(
          v2Device.bundle,
          policyActor.token,
        );
        expect(v2DeviceRes.status, await v2DeviceRes.clone().text()).toBe(200);

        const synced = await rotateDocumentDekViaSync();
        return {
          ...synced,
          deviceUserId: policyActor.userId,
          groupId: initialPolicy.principalId,
          groupOrgId: initialPolicy.organizationId,
          reciteContainerId: recite.child.containerId,
          reciteOrgId: asVerifiedContainerManifest(recite.root.bundle).state
            .organizationId,
        };
      },
    );

    const entries = await sequenceVerifyAllKindsAndLoadEntries(provisioned, {
      minLeafKinds: 4,
    });

    expectChainedLeafKind(entries, {
      expected: [1, 2],
      kind: "access_manifest_head",
      objectId: ids.reciteContainerId,
      objectKind: "container",
      organizationId: ids.reciteOrgId,
    });
    expectChainedLeafKind(entries, {
      expected: [1, 2],
      kind: "principal_policy_head",
      organizationId: ids.groupOrgId,
      principalId: ids.groupId,
      principalType: "group",
    });
    expectChainedLeafKind(entries, {
      expected: [1, 2],
      kind: "user_device_state_head",
      userId: ids.deviceUserId,
    });
    expectChainedLeafKind(entries, {
      documentId: ids.syncDocId,
      expected: [1, 2],
      kind: "document_content_key_bundle",
      organizationId: ids.syncOrgId,
    });
  });
});
