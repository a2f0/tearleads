import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  computePrincipalStateHash,
  generateKemSeedAndKeyPair,
  makeVerifiedPrincipalPolicy,
} from "@tearleads/crypto";
import { MAX_STAGED_CARRIED_REKEYS } from "@tearleads/validators/util";
import {
  bootstrapCarryCapOrg,
  createChildWithState,
  createMidAndLeaf,
  currentDocumentContainerIds,
  expectCarriedRekeyLimitReached,
  manifestHeadHash,
  seedCarryNodes,
} from "../../../../test/helpers/containers/carriedRekeyCapSeed";
import { carriedRekeyStageHeaders } from "../../../../test/helpers/containers/carriedRekeyStages";
import { createChild } from "../../../../test/helpers/containers/containerMutationRoutes";
import { buildGroupGrantRequest } from "../../../../test/helpers/containers/containerShareRequests";
import {
  buildDocumentLinkRequest,
  buildDocumentUnlinkRequest,
} from "../../../../test/helpers/documents/documentLinkMutation";
import { postDocumentPurge } from "../../../../test/helpers/documents/documentPurge";
import { createDocument } from "../../../../test/helpers/keyingWriterProjectionKit";
import { putGroupPrincipalPolicy } from "../../../../test/helpers/principals/groupPolicyContainerCommits";
import {
  createSignedPrincipalState,
  loadVerifiedPrincipalPolicy,
  submitOrganizationGroupPolicyCommit,
} from "../../../../test/helpers/principals/principalPolicy";
import { routeApp } from "../../../routeApp";

function postDocumentAction(
  token: string,
  documentId: string,
  action: "link" | "unlink",
  body: unknown,
) {
  return routeApp.request(`/documents/${documentId}/${action}`, {
    body: JSON.stringify(body),
    headers: carriedRekeyStageHeaders(token),
    method: "POST",
  });
}

test("document link enforces the 1,024 carry-node cap atomically while unlink and purge never refuse", async () => {
  const { organizationId, owner, root } = await bootstrapCarryCapOrg();

  const folderA = await createChildWithState({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });
  const folderB = await createChild({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });
  const doc = await createDocument({ owner, root });
  const purgeableDoc = await createDocument({ owner, root });

  await seedCarryNodes(
    organizationId,
    root.kekState.containerId,
    MAX_STAGED_CARRIED_REKEYS - 1,
  );

  // 1,023 -> 1,024: linking `doc` (in root) to `folderA` adds `folderA` (+1 -> 1,024).
  const linkARes = await postDocumentAction(
    owner.token,
    doc.id,
    "link",
    await buildDocumentLinkRequest({
      child: folderA.response,
      createdDocument: doc,
      owner,
      root,
    }),
  );
  expect(linkARes.status, await linkARes.clone().text()).toBe(200);
  const linkedA = (await linkARes.json()) as {
    bundleDigest: string;
    contentKeyEpoch: number;
    eventHash: string;
    id: string;
    manifestHash: string;
    targetHash: string;
  };
  const linksAfterA = await currentDocumentContainerIds(doc.id);
  expect(linksAfterA).toEqual(
    [root.kekState.containerId, folderA.containerId].sort(),
  );

  // 1,024 -> 1,025: linking `doc` to `folderB` too would add `folderB` -> 409!
  const folderATarget = {
    containerId: folderA.containerId,
    containerKeyEpoch: folderA.kekState.containerKeyEpoch,
    containerKeyEpochId: folderA.kekState.containerKeyEpochId,
    containerManifestHash: folderA.bundle.manifestHash,
  };
  const docAfterA = {
    ...doc,
    accessManifest: {
      ...doc.accessManifest,
      manifestHash: linkedA.manifestHash,
      state: {
        ...Object(doc.accessManifest.state),
        epoch: 2,
        linkedContainerIds: linksAfterA,
        previousManifestHash: doc.manifestHash,
      },
    },
    contentKeyBundle: {
      ...doc.contentKeyBundle,
      targets: [
        ...doc.contentKeyBundle.targets,
        { ...doc.contentKeyBundle.targets[0], ...folderATarget },
      ],
    },
    documentKekTargets: {
      ...doc.documentKekTargets,
      targets: [...doc.documentKekTargets.targets, folderATarget],
    },
    manifestHash: linkedA.manifestHash,
  };
  const linkBRes = await postDocumentAction(
    owner.token,
    doc.id,
    "link",
    await buildDocumentLinkRequest({
      child: folderB,
      createdDocument: docAfterA as typeof doc,
      owner,
      root,
    }),
  );
  await expectCarriedRekeyLimitReached(linkBRes);
  // Atomic rollback: links and manifest head did not advance.
  expect(await currentDocumentContainerIds(doc.id)).toEqual(linksAfterA);
  expect(await manifestHeadHash("document", doc.id)).toBe(linkedA.manifestHash);

  // At 1,024, `purge` and `unlink` NEVER refuse.
  const purgeRes = await postDocumentPurge({
    documentId: purgeableDoc.id,
    documentManifestHash: purgeableDoc.manifestHash,
    owner,
    root,
    token: owner.token,
  });
  expect(purgeRes.status, await purgeRes.clone().text()).toBe(200);

  const unlinkRes = await postDocumentAction(
    owner.token,
    doc.id,
    "unlink",
    await buildDocumentUnlinkRequest({
      child: folderA.response,
      linkedDocument: {
        ...(docAfterA as typeof doc),
        ...linkedA,
      },
      owner,
      root,
    }),
  );
  expect(unlinkRes.status, await unlinkRes.clone().text()).toBe(200);
  expect(await currentDocumentContainerIds(doc.id)).toEqual([
    root.kekState.containerId,
  ]);
}, 60_000);

test("group policy grant addition enforces the 1,024 carry-node cap and rolls back policy and container atomically", async () => {
  const { organizationId, owner, root } = await bootstrapCarryCapOrg();
  const { leaf: target, mid } = await createMidAndLeaf(root, owner);

  const groupId = crypto.randomUUID();
  const group = await putGroupPrincipalPolicy({
    actor: owner,
    principalId: groupId,
  });

  // Fill the org to 1,024 carry nodes before attempting a group grant on `target`
  // (which would bring `mid` into the carry set as #1,025).
  await seedCarryNodes(
    organizationId,
    root.kekState.containerId,
    MAX_STAGED_CARRIED_REKEYS,
  );

  const nextGrants = [
    { accessLevel: "read" as const, containerId: target.containerId },
  ];
  const signed = await createSignedPrincipalState({
    grants: nextGrants,
    keyEpoch: group.policy.keyEpoch + 1,
    members: group.policy.projection.map((member) => ({
      userId: member.userId,
    })),
    prevStateHash: group.stateHash,
    principalId: groupId,
    principalKem: generateKemSeedAndKeyPair(),
    principalType: "group",
    projection: [...group.policy.projection],
    signerUserId: owner.userId,
    signerUserKeyFingerprint: owner.fingerprint,
    signingPrivateKey: owner.signing.signingPrivateKey,
    version: group.policy.version + 1,
  });
  const nextStateHash = await computePrincipalStateHash(signed.state);
  const nextState = {
    ...signed.state,
    createdAt: signed.state.signedAt,
    stateHash: nextStateHash,
  };
  const nextPolicy = makeVerifiedPrincipalPolicy({
    checkpoint: {
      principalId: groupId,
      principalType: "group",
      stateHash: nextStateHash,
      version: nextState.version,
    },
    grants: signed.grants,
    history: [
      {
        grants: group.policy.grants,
        projection: group.policy.projection,
        state: group.policy.state,
      },
      {
        grants: signed.grants,
        projection: signed.projection,
        state: nextState,
      },
    ],
    keyEpoch: nextState.keyEpoch,
    principalId: groupId,
    principalType: "group",
    projection: signed.projection,
    state: nextState,
    stateHash: nextStateHash,
    version: nextState.version,
  });
  const grantMutation = await buildGroupGrantRequest({
    parentKekState: mid.kekState,
    previous: target.bundle,
    previousContainerPath: [root.bundle, mid.bundle, target.bundle],
    previousKekState: target.kekState,
    principalPolicy: nextPolicy,
    principalReference: {
      keyEpoch: nextPolicy.keyEpoch,
      keyFingerprint: nextPolicy.state.keyFingerprint,
      principalId: groupId,
      principalType: "group",
      stateHash: nextStateHash,
      version: nextPolicy.version,
    },
    signer: owner,
  });

  const targetHeadBefore = await manifestHeadHash(
    "container",
    target.containerId,
  );
  const response = await submitOrganizationGroupPolicyCommit({
    actor: owner,
    groupId,
    groupPolicy: {
      containerMutations: [grantMutation],
      encryptedPayload: signed.encryptedPayload,
      grants: signed.grants,
      memberEnvelopes: signed.memberEnvelopes,
      projection: signed.projection,
      state: signed.state,
    },
    organizationId,
  });
  await expectCarriedRekeyLimitReached(response);
  // Both the group policy and the container rolled back atomically.
  expect(
    (await loadVerifiedPrincipalPolicy(db, "group", groupId)).stateHash,
  ).toBe(group.stateHash);
  expect(await manifestHeadHash("container", target.containerId)).toBe(
    targetHeadBefore,
  );
}, 60_000);
