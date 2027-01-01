import { expect, test } from "bun:test";
import { generateKemSeedAndKeyPair } from "../../encapsulation/generateKeyPair";
import {
  createPolicySigner,
  policyMember,
  signPolicyState,
} from "../principalPolicy/principalPolicyTestFixtures";
import {
  expectPageAccepted,
  expectPageRefused,
  historyFixture,
  historyHead,
  roundTripHistoryVerifier,
} from "./principalPolicyHistoryTestFixtures";

type SignedPolicy = Awaited<ReturnType<typeof signPolicyState>>;

test("a later page still requires a predecessor admin and verifies grant commitments", async () => {
  const { create, shared, signer, first } = await historyFixture();
  const outsider = await createPolicySigner("outsider");
  const verifier = create();
  await expectPageAccepted(verifier, [first.entry], [signer]);
  const unauthorized = await signPolicyState({
    ...shared,
    version: 2,
    prevStateHash: first.state.stateHash,
    signer: outsider,
    members: [{ userId: signer.userId }, { userId: outsider.userId }],
    projection: [
      policyMember(signer, "admin"),
      policyMember(outsider, "admin"),
    ],
  });
  await expectPageRefused(
    verifier,
    "unauthorized",
    [unauthorized.entry],
    [outsider],
  );
  const grants = await signPolicyState({
    ...shared,
    version: 2,
    prevStateHash: first.state.stateHash,
    grants: [{ containerId: "root", accessLevel: "read" }],
  });
  await expectPageRefused(
    verifier,
    "hash_mismatch",
    [{ ...grants.entry, grants: [] }],
    [signer],
  );
  await expectPageAccepted(verifier, [grants.entry], [signer]);
});

test.each([false, true])(
  "a page boundary cannot bypass key rotation for member removal (restart=%s)",
  async (restart) => {
    const { create, scope, shared, signer } = await historyFixture();
    const first = await signPolicyState({
      ...shared,
      members: [...shared.members, { userId: "removed" }],
      projection: [
        policyMember(signer, "admin"),
        policyMember(await createPolicySigner("removed")),
      ],
      version: 1,
      prevStateHash: null,
    });
    const second = await signPolicyState({
      ...shared,
      version: 2,
      prevStateHash: first.state.stateHash,
    });
    let verifier = create();
    await expectPageAccepted(verifier, [first.entry], [signer]);
    if (restart) verifier = await roundTripHistoryVerifier(verifier, scope);
    await expectPageRefused(
      verifier,
      "key_epoch_reuse",
      [second.entry],
      [signer],
    );
    const rotated = await signPolicyState({
      ...shared,
      version: 2,
      prevStateHash: first.state.stateHash,
      keyEpoch: 2,
      principalKeyPair: generateKemSeedAndKeyPair(),
    });
    await expectPageAccepted(verifier, [rotated.entry], [signer]);
    expect(verifier.finish(historyHead(rotated.state)).ok).toBe(true);
  },
);

/** A history whose later entries may cite an external admin group's two heads. */
async function externalAuthorityFixture() {
  const history = await historyFixture();
  const { shared, first } = history;
  const external = await createPolicySigner("external");
  const admins = {
    principalId: "admins",
    members: [{ userId: external.userId }],
    signer: external,
  };
  const authorityFirst = await signPolicyState({
    ...admins,
    version: 1,
    prevStateHash: null,
  });
  const authoritySecond = await signPolicyState({
    ...admins,
    version: 2,
    prevStateHash: authorityFirst.state.stateHash,
    keyEpoch: 2,
  });
  const groupHead = ({ state }: SignedPolicy) => ({
    ...historyHead(state),
    principalType: "group" as const,
  });
  const oldHead = groupHead(authorityFirst);
  const newHead = groupHead(authoritySecond);
  const oldAuthority = {
    currentHead: oldHead,
    states: [{ head: oldHead, projection: authorityFirst.entry.projection }],
  };
  const newAuthority = {
    currentHead: newHead,
    states: [
      ...oldAuthority.states,
      { head: newHead, projection: authoritySecond.entry.projection },
    ],
  };
  const signAsExternal = (
    version: number,
    previous: SignedPolicy,
    externalAuthority: typeof oldHead,
  ) =>
    signPolicyState({
      ...shared,
      projection: first.entry.projection,
      version,
      prevStateHash: previous.state.stateHash,
      externalAuthority,
      signer: external,
    });
  return {
    ...history,
    external,
    newAuthority,
    newHead,
    oldAuthority,
    oldHead,
    signAsExternal,
  };
}

test.each([false, true])(
  "external authority cannot regress across an uncited page (restart=%s)",
  async (restart) => {
    const {
      create,
      external,
      first,
      newAuthority,
      newHead,
      oldHead,
      scope,
      shared,
      signAsExternal,
      signer,
    } = await externalAuthorityFixture();
    const second = await signAsExternal(2, first, newHead);
    const third = await signPolicyState({
      ...shared,
      version: 3,
      prevStateHash: second.state.stateHash,
    });
    const fourth = await signAsExternal(4, third, oldHead);
    let verifier = create();
    expect(verifier.getExternalAuthorityReference()).toBeNull();
    await expectPageAccepted(
      verifier,
      [first.entry, second.entry],
      [signer, external],
      { externalAuthority: newAuthority },
    );
    await expectPageAccepted(verifier, [third.entry], [signer]);
    if (restart) verifier = await roundTripHistoryVerifier(verifier, scope);
    const citation = verifier.getExternalAuthorityReference();
    expect(citation).toEqual(newHead);
    if (!citation) throw new Error("Missing accepted authority citation");
    Reflect.set(citation, "stateHash", "f".repeat(64));
    expect(verifier.getExternalAuthorityReference()).toEqual(newHead);
    await expectPageRefused(verifier, "rollback", [fourth.entry], [external], {
      externalAuthority: newAuthority,
    });
    expect(verifier.finish(historyHead(third.state)).ok).toBe(true);
    const validFourth = await signAsExternal(4, third, newHead);
    await expectPageAccepted(verifier, [validFourth.entry], [external], {
      externalAuthority: newAuthority,
    });
  },
);

test.each([false, true])(
  "a failed page cannot advance the remembered external authority (restart=%s)",
  async (restart) => {
    const {
      create,
      external,
      first,
      newAuthority,
      newHead,
      oldAuthority,
      oldHead,
      scope,
      signAsExternal,
      signer,
    } = await externalAuthorityFixture();
    const second = await signAsExternal(2, first, oldHead);
    let verifier = create();
    await expectPageAccepted(
      verifier,
      [first.entry, second.entry],
      [signer, external],
      { externalAuthority: oldAuthority },
    );
    const third = await signAsExternal(3, second, newHead);
    await expectPageRefused(
      verifier,
      "signature_mismatch",
      [
        {
          ...third.entry,
          state: { ...third.state, signature: second.state.signature },
        },
      ],
      [external],
      { externalAuthority: newAuthority },
    );
    if (restart) verifier = await roundTripHistoryVerifier(verifier, scope);
    const validThird = await signAsExternal(3, second, oldHead);
    await expectPageAccepted(verifier, [validThird.entry], [external], {
      externalAuthority: newAuthority,
    });
    expect(verifier.finish(historyHead(validThird.state)).ok).toBe(true);
  },
);
