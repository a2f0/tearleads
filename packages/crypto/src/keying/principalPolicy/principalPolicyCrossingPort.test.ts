import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { principalKeyingClient } from "../core/principalKeyingClient";
import { createPrincipalPolicyHistoryVerifier } from "../principalPolicyHistory/principalPolicyHistory";
import {
  verifyPrincipalPolicyBundle,
  verifyPrincipalPolicySnapshot,
} from "./principalPolicy";
import { normalizePrincipalPolicyStateChainEntry } from "./principalPolicyChainEntry";
import { answerOf, chainOf } from "./principalPolicyPort.testFixtures";
import {
  createPolicySigner,
  policyMember,
  signPolicyState,
} from "./principalPolicyTestFixtures";

/*
 * How a chain and its states cross: what does not fit one keying request,
 * and what a state's external authority crosses as.
 */

afterEach(() => {
  mock.restore();
});

test("a chain too long for one keying request is still verified as a bundle", async () => {
  const { signer, bundle } = await chainOf(59);
  expect(JSON.stringify(bundle).length).toBeGreaterThan(512 * 1024);
  const whole = spyOn(principalKeyingClient, "verifyPrincipalPolicyChain");
  expect(
    await answerOf(
      verifyPrincipalPolicyBundle({ bundle, signerPublicKeys: [signer] }),
    ),
  ).toEqual({ ok: true });
  expect(
    await answerOf(
      verifyPrincipalPolicyBundle({
        bundle: {
          ...bundle,
          currentMemberEnvelopes: {
            ...bundle.currentMemberEnvelopes,
            envelopes: [],
          },
        },
        signerPublicKeys: [signer],
      }),
    ),
  ).toEqual({
    ok: false,
    code: "hash_mismatch",
    message:
      "principal policy member envelope root does not match current state",
  });
  expect(whole).not.toHaveBeenCalled();
});

test("a state's external authority crosses in a chain as it crosses alone", async () => {
  const signer = await createPolicySigner();
  const head = {
    principalType: "group" as const,
    principalId: "admins",
    version: 3,
    keyEpoch: 1,
    stateHash: "ab".repeat(32),
    keyFingerprint: "cd".repeat(32),
  };
  const { entry } = await signPolicyState({
    principalId: "group-cited",
    signer,
    version: 1,
    prevStateHash: null,
    members: [{ userId: signer.userId }],
    externalAuthority: head,
  });
  const citing = (externalAuthority: unknown) =>
    normalizePrincipalPolicyStateChainEntry({
      ...entry,
      state: { ...entry.state, externalAuthority: externalAuthority as never },
    });
  expect((await citing({ ...head })).state.stateHash).toBe(
    entry.state.stateHash,
  );
  // A field the state's hash does not cover changes nothing.
  expect((await citing({ ...head, note: "kept" })).projection).toHaveLength(1);

  class Authority {
    readonly principalType = head.principalType;
    readonly principalId = head.principalId;
    readonly version = head.version;
    readonly keyEpoch = head.keyEpoch;
    readonly stateHash = head.stateHash;
    readonly keyFingerprint = head.keyFingerprint;
  }
  const hidden = Object.defineProperty({ ...head }, "version", {
    value: head.version,
    enumerable: false,
  });
  const inherited = Object.create({ ...head });
  for (const authority of [new Authority(), hidden, inherited, [head]]) {
    await expect(citing(authority)).rejects.toThrow(
      "Principal state externalAuthority is invalid",
    );
  }
  // An authority that holds an object is not read twice to be measured: its
  // entry is normalized as one too long for a request is, to the same answer.
  expect(
    (await citing({ ...head, nested: { kept: [1, 2] } })).state.stateHash,
  ).toBe(entry.state.stateHash);
  // An authority too long for a state is refused as the state is alone.
  await expect(citing({ ...head, note: "n".repeat(70_000) })).rejects.toThrow(
    "principal state is larger than a keying request carries",
  );
});

test("a signer is found by its user and its fingerprint, not by their text", async () => {
  const signer = await createPolicySigner("user:x");
  const fingerprint = signer.signingKeyFingerprint;
  // `user:x:<hex>` is also what `user` and `x:<hex>` spell.
  const claimed = {
    ...signer,
    userId: "user",
    signingKeyFingerprint: `x:${fingerprint}`,
  };
  const { entry } = await signPolicyState({
    principalId: "group-colon",
    signer: claimed,
    version: 1,
    prevStateHash: null,
    members: [{ userId: "user" }],
    projection: [policyMember(claimed, "admin")],
  });
  const snapshot = {
    currentState: entry.state,
    currentProjection: entry.projection,
    currentGrants: entry.grants,
    previousStates: [],
  };
  const refused = {
    ok: false,
    code: "missing_dependency" as const,
    message: "principal policy signer public key is unavailable",
  };
  expect(
    await answerOf(
      verifyPrincipalPolicySnapshot({ snapshot, signerPublicKeys: [signer] }),
    ),
  ).toEqual(refused);
  // The checks a history page is verified with look a signer up alike.
  const verifier = createPrincipalPolicyHistoryVerifier({
    principalId: "group-colon",
    principalType: "group",
  });
  expect(
    await answerOf(
      verifier.append({ entries: [entry], signerPublicKeys: [signer] }),
    ),
  ).toEqual(refused);
});

test("an external authority head is its fields, not their text", async () => {
  const signer = await createPolicySigner("user");
  const hash = "ab".repeat(32);
  // `group:org:2:1:1:<hash>:f` is what both of these heads spell when their
  // fields are joined with colons.
  const held = {
    principalType: "group" as const,
    principalId: "org:2",
    version: 1,
    keyEpoch: 1,
    stateHash: hash,
    keyFingerprint: "f",
  };
  const shifted = {
    ...held,
    principalId: "org",
    version: 2,
    stateHash: `1:${hash}`,
  };
  const authority = {
    currentHead: held,
    states: [
      {
        head: held,
        projection: [policyMember(signer, "admin")],
      },
    ],
  };
  const verifyWithCitation = async (externalAuthority: typeof held) => {
    const { entry } = await signPolicyState({
      principalId: "group-ext-head",
      signer,
      version: 1,
      prevStateHash: null,
      members: [],
      projection: [],
      externalAuthority,
    });
    return answerOf(
      verifyPrincipalPolicySnapshot({
        snapshot: {
          currentState: entry.state,
          currentProjection: entry.projection,
          currentGrants: entry.grants,
          previousStates: [],
        },
        externalAuthority: authority,
        signerPublicKeys: [signer],
      }),
    );
  };
  expect(await verifyWithCitation(held)).toEqual({ ok: true });
  expect(await verifyWithCitation(shifted)).toEqual({
    ok: false,
    code: "unauthorized",
    message: "initial principal policy state signer is not an admin",
  });
});

test("a payload that is no text is refused on the long path as on the short", async () => {
  const signer = await createPolicySigner();
  const { bundle } = await chainOf(59, [signer]);
  const whole = spyOn(principalKeyingClient, "verifyPrincipalPolicyChain");
  expect(
    await answerOf(
      verifyPrincipalPolicyBundle({
        bundle: { ...bundle, currentPayload: { ciphertext: 7 as never } },
        signerPublicKeys: [signer],
      }),
    ),
  ).toEqual({
    ok: false,
    code: "invalid_shape",
    message: "principal policy payload ciphertext must be a string",
  });
  expect(whole).not.toHaveBeenCalled();
});
