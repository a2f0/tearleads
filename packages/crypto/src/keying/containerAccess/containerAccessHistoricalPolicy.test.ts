import { expect, test } from "bun:test";
import { createReferencedUserDeviceHead } from "../containerKek/containerUserRecipientKey.testFixtures";
import { fixtureHash } from "../core/canonical.testFixtures";
import type {
  ContainerGrantPrincipalHead,
  VerifiedPrincipalPolicy,
} from "../index";
import {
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
import {
  createGrantBody,
  userGrant,
  verifyContainerNextTransition,
} from "./containerAccessScenario.testFixtures";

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

async function createHistoricalGroupPolicy(input: {
  readonly principalId: string;
  readonly hashPrefix: string;
  readonly formerUserId: string;
  readonly laterUserId: string;
  readonly role?: "member" | "admin";
}) {
  const historicalHead: ContainerGrantPrincipalHead = {
    principalType: "group",
    principalId: input.principalId,
    version: 1,
    keyEpoch: 1,
    stateHash: await fixtureHash(`${input.hashPrefix}-state-1`),
    keyFingerprint: await fixtureHash(`${input.hashPrefix}-key-1`),
  };
  const currentHead: ContainerGrantPrincipalHead = {
    ...historicalHead,
    version: 2,
    keyEpoch: 2,
    stateHash: await fixtureHash(`${input.hashPrefix}-state-2`),
    keyFingerprint: await fixtureHash(`${input.hashPrefix}-key-2`),
  };
  const formerIdentity = await createPolicySigner(input.formerUserId);
  const laterIdentity = await createPolicySigner(input.laterUserId);
  const formerMember = policyMember(formerIdentity, input.role);
  const laterMember = policyMember(laterIdentity, input.role);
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
  return {
    historicalHead,
    formerIdentity,
    laterIdentity,
    formerMember,
    laterMember,
    policy,
  };
}

test("historical access resolves membership at the manifest's exact policy head", async () => {
  const { historicalHead, formerMember, laterMember, policy } =
    await createHistoricalGroupPolicy({
      principalId: "historical-group",
      hashPrefix: "historical-group",
      formerUserId: "former-member",
      laterUserId: "later-member",
    });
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
  const { historicalHead, formerIdentity, laterIdentity, policy } =
    await createHistoricalGroupPolicy({
      principalId: "historical-verification-group",
      hashPrefix: "historical-verification",
      formerUserId: "former-admin",
      laterUserId: "later-admin",
      role: "admin",
    });
  const formerMember = formerIdentity.userId;
  const laterMember = laterIdentity.userId;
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
    const body = createGrantBody(
      previous,
      userGrant(`reader-${signerUserId}`, "read"),
      readerHead,
    );
    const {
      event,
      manifest,
      manifestHash,
      result: current,
    } = await verifyContainerNextTransition({
      previous,
      body,
      signer: signerUserId === formerMember ? formerIdentity : laterIdentity,
      signerUserId,
      principalPolicies: [policy],
      stateOverrides: {
        directGrants: [...previous.state.directGrants, body.grant],
        referencedUserDeviceHeads: [
          ...previous.state.referencedUserDeviceHeads,
          readerHead,
        ],
      },
    });
    return {
      current,
      historical: await verifyContainerAccessManifest({
        event,
        expectedManifestHash: manifestHash,
        manifest,
        previousContainerPath: [previous],
        previousManifest: previous,
        principalPolicies: [policy],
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
