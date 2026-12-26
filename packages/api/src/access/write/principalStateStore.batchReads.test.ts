import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  createSignedPrincipalSigner,
  storeSignedPrincipalState,
} from "../../../test/helpers/accessWrite/principalStateFixtures";
import {
  getCurrentPrincipalStates,
  getPrincipalStatesForReferences,
  listPrincipalProjectionMembersForStates,
  principalStateReferenceKey,
} from "../read/principalStateStore";

test("getCurrentPrincipalStates batches latest state lookup by principal id", async () => {
  const signer = await createSignedPrincipalSigner();
  const firstPrincipalId = crypto.randomUUID();
  const secondPrincipalId = crypto.randomUUID();

  const storedFirstStateInitial = await storeSignedPrincipalState({
    principalType: "organization",
    principalId: firstPrincipalId,
    signedAt: new Date("2026-04-07T15:00:00.000Z").toISOString(),
    signer,
    signingPrivateKey: signer.signingPrivateKey,
  });

  await storeSignedPrincipalState({
    principalType: "organization",
    principalId: firstPrincipalId,
    version: 2,
    prevStateHash: storedFirstStateInitial.stateHash,
    keyEpoch: 2,
    signedAt: new Date("2026-04-07T15:05:00.000Z").toISOString(),
    signer,
    signingPrivateKey: signer.signingPrivateKey,
  });

  await storeSignedPrincipalState({
    principalType: "organization",
    principalId: secondPrincipalId,
    signedAt: new Date("2026-04-07T15:10:00.000Z").toISOString(),
    signer,
    signingPrivateKey: signer.signingPrivateKey,
  });

  const currentStates = await getCurrentPrincipalStates(
    "organization",
    [secondPrincipalId, firstPrincipalId, firstPrincipalId],
    db,
  );

  expect(currentStates.get(firstPrincipalId)?.version).toBe(2);
  expect(currentStates.get(firstPrincipalId)?.keyEpoch).toBe(2);
  expect(currentStates.get(secondPrincipalId)?.version).toBe(1);
  expect(currentStates.get(secondPrincipalId)?.keyEpoch).toBe(1);
});

test("getPrincipalStatesForReferences batches exact historical state lookup by referenced head", async () => {
  const signer = await createSignedPrincipalSigner();
  const principalId = crypto.randomUUID();

  const firstState = await storeSignedPrincipalState({
    principalType: "group",
    principalId,
    signedAt: new Date("2026-04-07T15:20:00.000Z").toISOString(),
    signer,
    signingPrivateKey: signer.signingPrivateKey,
  });
  const secondState = await storeSignedPrincipalState({
    principalType: "group",
    principalId,
    version: 2,
    prevStateHash: firstState.stateHash,
    keyEpoch: 2,
    signedAt: new Date("2026-04-07T15:25:00.000Z").toISOString(),
    signer,
    signingPrivateKey: signer.signingPrivateKey,
  });

  const states = await getPrincipalStatesForReferences(
    [firstState, secondState, firstState],
    db,
  );

  expect(states.get(principalStateReferenceKey(firstState))?.version).toBe(1);
  expect(states.get(principalStateReferenceKey(firstState))?.stateHash).toBe(
    firstState.stateHash,
  );
  expect(states.get(principalStateReferenceKey(secondState))?.version).toBe(2);
  expect(states.get(principalStateReferenceKey(secondState))?.stateHash).toBe(
    secondState.stateHash,
  );
});

test("listPrincipalProjectionMembersForStates batches projection lookup by current state", async () => {
  const signer = await createSignedPrincipalSigner();
  const firstPrincipalId = crypto.randomUUID();
  const secondPrincipalId = crypto.randomUUID();
  const firstMemberId = (await createSignedPrincipalSigner()).signerUserId;
  const secondMemberId = (await createSignedPrincipalSigner()).signerUserId;

  const storeGroupWithMember = (
    principalId: string,
    memberId: string,
    signedAt: string,
  ) =>
    storeSignedPrincipalState({
      principalType: "group",
      principalId,
      members: [{ userId: signer.signerUserId }, { userId: memberId }],
      projection: [
        { userId: signer.signerUserId, role: "admin" as const },
        { userId: memberId, role: "member" as const },
      ],
      signedAt,
      signer,
      signingPrivateKey: signer.signingPrivateKey,
    });

  const firstState = await storeGroupWithMember(
    firstPrincipalId,
    firstMemberId,
    new Date("2026-04-07T16:00:00.000Z").toISOString(),
  );
  const secondState = await storeGroupWithMember(
    secondPrincipalId,
    secondMemberId,
    new Date("2026-04-07T16:05:00.000Z").toISOString(),
  );

  const projections = await listPrincipalProjectionMembersForStates(
    "group",
    [secondState, firstState, firstState],
    db,
  );

  const firstKey = `${firstPrincipalId}:${firstState.stateHash}`;
  const secondKey = `${secondPrincipalId}:${secondState.stateHash}`;
  expect(
    projections
      .get(firstKey)
      ?.map((member) => `${member.userId}:${member.role}`)
      .sort(),
  ).toEqual([`${firstMemberId}:member`, `${signer.signerUserId}:admin`].sort());
  expect(
    projections
      .get(secondKey)
      ?.map((member) => `${member.userId}:${member.role}`)
      .sort(),
  ).toEqual(
    [`${secondMemberId}:member`, `${signer.signerUserId}:admin`].sort(),
  );
});
