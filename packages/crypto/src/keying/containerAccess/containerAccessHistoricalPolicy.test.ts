import { expect, test } from "bun:test";
import { createVerifiedContainerAccessEvent } from "../access/accessEvent.testFixtures";
import { createReferencedUserDeviceHead } from "../containerKek/containerUserRecipientKey.testFixtures";
import { fixtureHash } from "../core/canonical.testFixtures";
import type {
  ContainerAccessEventBody,
  ContainerAccessManifestState,
  ContainerGrantPrincipalHead,
  VerifiedPrincipalPolicy,
} from "../index";
import {
  computeAccessManifestHash,
  deriveContainerAccessManifest,
  resolveContainerPathUserAccessLevel,
  resolveContainerStatePathUserAccessLevel,
  resolveHistoricalContainerPathUserAccessLevel,
  verifyContainerAccessManifest,
} from "../index";
import {
  createPolicySigner,
  policyMember,
} from "../principalPolicy/principalPolicyTestFixtures";
import {
  createContainerManifestFixture,
  createPrincipalPolicyFixture,
} from "./containerAccess.testFixtures";

function policyState(
  reference: ContainerGrantPrincipalHead,
): VerifiedPrincipalPolicy["state"] {
  return {
    principalType: reference.principalType,
    principalId: reference.principalId,
    version: reference.version,
    keyEpoch: reference.keyEpoch,
    stateHash: reference.stateHash,
    keyFingerprint: reference.keyFingerprint,
  } as VerifiedPrincipalPolicy["state"];
}

test("historical access resolves membership at the manifest's exact policy head", async () => {
  const historicalHead: ContainerGrantPrincipalHead = {
    principalType: "group",
    principalId: "historical-group",
    version: 1,
    keyEpoch: 1,
    stateHash: await fixtureHash("historical-group-state-1"),
    keyFingerprint: await fixtureHash("historical-group-key-1"),
  };
  const currentHead: ContainerGrantPrincipalHead = {
    ...historicalHead,
    version: 2,
    keyEpoch: 2,
    stateHash: await fixtureHash("historical-group-state-2"),
    keyFingerprint: await fixtureHash("historical-group-key-2"),
  };
  const formerMember = policyMember(await createPolicySigner("former-member"));
  const laterMember = policyMember(await createPolicySigner("later-member"));
  const currentPolicy = createPrincipalPolicyFixture(currentHead);
  const policy = {
    ...currentPolicy,
    projection: [laterMember],
    history: [
      {
        grants: [],
        projection: [formerMember],
        state: policyState(historicalHead),
      },
      {
        grants: [],
        projection: [laterMember],
        state: policyState(currentHead),
      },
    ],
  } as unknown as VerifiedPrincipalPolicy;
  const historicalManifest = await createContainerManifestFixture({
    containerId: "historical-membership-container",
    directGrants: [
      {
        accessLevel: "read",
        subjectId: historicalHead.principalId,
        subjectType: "group",
      },
    ],
    referencedPrincipalHeads: [historicalHead],
  });

  expect(
    resolveHistoricalContainerPathUserAccessLevel({
      path: [historicalManifest],
      principalPolicies: [policy],
      userId: formerMember.userId,
    }),
  ).toBe("read");
  for (const userId of [formerMember.userId, laterMember.userId]) {
    expect(
      resolveContainerStatePathUserAccessLevel({
        states: [historicalManifest.state],
        principalPolicies: [policy],
        userId,
      }),
    ).toBe(
      resolveContainerPathUserAccessLevel({
        path: [historicalManifest],
        principalPolicies: [policy],
        userId,
      }),
    );
  }
  expect(
    resolveContainerStatePathUserAccessLevel({
      states: [historicalManifest.state],
      principalPolicies: [policy],
      userId: formerMember.userId,
    }),
  ).toBeNull();
  expect(
    resolveHistoricalContainerPathUserAccessLevel({
      path: [historicalManifest],
      principalPolicies: [policy],
      userId: laterMember.userId,
    }),
  ).toBeNull();
  expect(
    resolveContainerPathUserAccessLevel({
      path: [historicalManifest],
      principalPolicies: [policy],
      userId: laterMember.userId,
    }),
  ).toBe("read");
});

test("historical manifest verification uses membership at the referenced policy head", async () => {
  const historicalHead: ContainerGrantPrincipalHead = {
    principalType: "group",
    principalId: "historical-verification-group",
    version: 1,
    keyEpoch: 1,
    stateHash: await fixtureHash("historical-verification-state-1"),
    keyFingerprint: await fixtureHash("historical-verification-key-1"),
  };
  const currentHead: ContainerGrantPrincipalHead = {
    ...historicalHead,
    version: 2,
    keyEpoch: 2,
    stateHash: await fixtureHash("historical-verification-state-2"),
    keyFingerprint: await fixtureHash("historical-verification-key-2"),
  };
  const formerIdentity = await createPolicySigner("former-admin");
  const laterIdentity = await createPolicySigner("later-admin");
  const formerMember = formerIdentity.userId;
  const laterMember = laterIdentity.userId;
  const currentPolicy = createPrincipalPolicyFixture(currentHead);
  const policy = {
    ...currentPolicy,
    projection: [policyMember(laterIdentity, "admin")],
    history: [
      {
        grants: [],
        projection: [policyMember(formerIdentity, "admin")],
        state: policyState(historicalHead),
      },
      {
        grants: [],
        projection: [policyMember(laterIdentity, "admin")],
        state: policyState(currentHead),
      },
    ],
  } as unknown as VerifiedPrincipalPolicy;
  const previous = await createContainerManifestFixture({
    containerId: "historical-verification-container",
    containerKeyEpochId: "historical-verification-key-epoch",
    directGrants: [
      {
        accessLevel: "admin",
        subjectId: historicalHead.principalId,
        subjectType: "group",
      },
    ],
    referencedPrincipalHeads: [historicalHead],
  });

  async function verifyGrant(signerUserId: string) {
    const readerHead = await createReferencedUserDeviceHead(
      `reader-${signerUserId}`,
    );
    const body: ContainerAccessEventBody = {
      containerKeyPublicKey: previous.state.containerKeyPublicKey,
      containerKeyEpochId: previous.state.containerKeyEpochId,
      eventType: "container.grant",
      grant: {
        accessLevel: "read",
        subjectId: `reader-${signerUserId}`,
        subjectType: "user",
      },
      referencedPrincipalHead: null,
      referencedUserDeviceHead: readerHead,
    };
    const event = await createVerifiedContainerAccessEvent({
      body,
      objectId: previous.state.containerId,
      organizationId: previous.state.organizationId,
      previousManifestHash: previous.manifestHash,
      signer: signerUserId === formerMember ? formerIdentity : laterIdentity,
      signerUserId,
    });
    const state: ContainerAccessManifestState = {
      ...previous.state,
      directGrants: [...previous.state.directGrants, body.grant],
      epoch: previous.state.epoch + 1,
      eventHash: event.eventHash,
      previousManifestHash: previous.manifestHash,
      referencedUserDeviceHeads: [
        ...previous.state.referencedUserDeviceHeads,
        readerHead,
      ],
    };
    const manifest = await deriveContainerAccessManifest(state);
    const base = {
      event,
      expectedManifestHash: await computeAccessManifestHash(manifest),
      manifest,
      previousContainerPath: [previous],
      previousManifest: previous,
      principalPolicies: [policy],
    };
    return {
      current: await verifyContainerAccessManifest(base),
      historical: await verifyContainerAccessManifest({
        ...base,
        authorizationMembership: "referenced",
      }),
    };
  }

  const former = await verifyGrant(formerMember);
  expect(former.current).toMatchObject({
    error: { code: "unauthorized" },
    ok: false,
  });
  expect(former.historical.ok).toBe(true);

  const later = await verifyGrant(laterMember);
  expect(later.current.ok).toBe(true);
  expect(later.historical).toMatchObject({
    error: { code: "unauthorized" },
    ok: false,
  });
});
