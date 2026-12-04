import { expect, test } from "bun:test";
import {
  deviceSignerName,
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { principalMutationJournalFixture as fixture } from "../../../test/helpers/data/principalMutationJournalFixture";
import {
  openPrincipalMutation,
  principalMutationJournalScopeId,
  sealPrincipalMutation,
} from "./principalMutationJournal";
import { readPrincipalMutation } from "./principalMutationJournalShape";

test("journal authenticates an owned complete request after identity reload", async () => {
  const input = await fixture();
  const authored = structuredClone(input.mutation);
  const privateKey = new Uint8Array(input.signingKeyPair.signingPrivateKey);
  const pending = sealPrincipalMutation(input);
  input.mutation.request.groupPolicy.encryptedPayload.ciphertext = "changed";
  const row = await pending;
  const reload = {
    scope: { ...input.scope },
    row: structuredClone(row),
    signingPublicKey: new Uint8Array(input.signingKeyPair.signingPublicKey),
  };
  expect(await openPrincipalMutation(reload)).toEqual(authored);
  expect(input.signingKeyPair.signingPrivateKey).toEqual(privateKey);
  const opened = await openPrincipalMutation(reload);
  if (opened.kind !== "compound") throw new Error("Expected compound journal");
  opened.request.groupPolicy.memberEnvelopes.length = 0;
  expect(await openPrincipalMutation(reload)).toEqual(authored);
});

test.each(["payload", "envelopes", "signature", "organization"] as const)(
  "journal rejects substituted %s without trusting policy state hashes",
  async (field) => {
    const input = await fixture();
    const row = await sealPrincipalMutation(input);
    if (field === "organization") row.organizationId = crypto.randomUUID();
    // Retain the exact original serialization except for the attacked artifact.
    const saved = JSON.parse(row.serializedRequest);
    if (field !== "organization") {
      const originalValue =
        field === "payload"
          ? saved.request.groupPolicy.encryptedPayload.ciphertext
          : field === "envelopes"
            ? saved.request.groupPolicy.memberEnvelopes[0].wrappedKey
            : saved.request.organizationPolicy.state.signature;
      row.serializedRequest = row.serializedRequest.replace(
        JSON.stringify(originalValue),
        JSON.stringify(`${originalValue}A`),
      );
    }
    await expect(
      openPrincipalMutation({
        scope: input.scope,
        row,
        signingPublicKey: input.signingKeyPair.signingPublicKey,
      }),
    ).rejects.toThrow("Saved principal mutation could not be authenticated");
  },
);

test.each([
  "identityTrustDomain",
  "organizationId",
  "userId",
  "signingFingerprint",
] as const)(
  "journal cannot cross its %s scope even with a rewritten row key",
  async (field) => {
    const input = await fixture();
    const row = await sealPrincipalMutation(input);
    const scope = { ...input.scope, [field]: crypto.randomUUID() };
    row.scopeId = await principalMutationJournalScopeId(scope);
    row.organizationId = scope.organizationId;
    await expect(
      openPrincipalMutation({
        scope,
        row,
        signingPublicKey: input.signingKeyPair.signingPublicKey,
      }),
    ).rejects.toThrow("Saved principal mutation could not be authenticated");
  },
);

test("journal sealing rejects a mismatched signing key pair before persistence", async () => {
  const input = await fixture();
  const other = generateSigningSeedAndKeyPair();
  const signingKeyPair = {
    ...input.signingKeyPair,
    signingPrivateKey: other.signingPrivateKey,
  };
  const original = new Uint8Array(signingKeyPair.signingPrivateKey);
  await expect(
    sealPrincipalMutation({ ...input, signingKeyPair }),
  ).rejects.toThrow("signing key pair differs");
  expect(signingKeyPair.signingPrivateKey).toEqual(original);
});

test("journal requires an explicit compound operation kind", async () => {
  const input = await fixture();
  expect(() =>
    readPrincipalMutation({ ...input.mutation, kind: undefined }, input.scope),
  ).toThrow("operation is unsupported");
  expect(readPrincipalMutation(input.mutation, input.scope).kind).toBe(
    "compound",
  );
});

test("journal rejects a duplicate Members policy before persistence", async () => {
  const input = await fixture(true);
  input.mutation.request.memberPolicy = input.mutation.request.groupPolicy;
  expect(() => readPrincipalMutation(input.mutation, input.scope)).toThrow(
    "Principal mutation journal Members target is duplicated",
  );
});

test("journal binds device-signed states to the current device id and fingerprint", async () => {
  const input = await fixture();
  const deviceId = "11111111-1111-4111-8111-111111111111";
  const otherDeviceId = "22222222-2222-4222-8222-222222222222";
  const deviceFp = await toFingerprint(
    generateSigningSeedAndKeyPair().signingPublicKey,
  );
  const otherFp = await toFingerprint(
    generateSigningSeedAndKeyPair().signingPublicKey,
  );
  const stateHash = "a".repeat(64);
  const deviceSignedMutation = {
    ...input.mutation,
    request: {
      ...input.mutation.request,
      groupPolicy: {
        ...input.mutation.request.groupPolicy,
        state: {
          ...input.mutation.request.groupPolicy.state,
          signerDeviceId: deviceSignerName({ deviceId, stateHash }),
          signerUserKeyFingerprint: deviceFp,
        },
      },
      organizationPolicy: {
        ...input.mutation.request.organizationPolicy,
        state: {
          ...input.mutation.request.organizationPolicy.state,
          signerDeviceId: deviceSignerName({ deviceId, stateHash }),
          signerUserKeyFingerprint: deviceFp,
        },
      },
    },
  };
  const deviceScope = {
    ...input.scope,
    deviceSigner: { deviceId, fingerprint: deviceFp },
  };

  expect(readPrincipalMutation(deviceSignedMutation, deviceScope).kind).toBe(
    "compound",
  );
  // Missing deviceSigner rejects device-signed states
  expect(() =>
    readPrincipalMutation(deviceSignedMutation, input.scope),
  ).toThrow("target or signer differs");
  // Wrong deviceId rejects
  expect(() =>
    readPrincipalMutation(deviceSignedMutation, {
      ...input.scope,
      deviceSigner: { deviceId: otherDeviceId, fingerprint: deviceFp },
    }),
  ).toThrow("target or signer differs");
  // Wrong fingerprint rejects
  expect(() =>
    readPrincipalMutation(deviceSignedMutation, {
      ...input.scope,
      deviceSigner: { deviceId, fingerprint: otherFp },
    }),
  ).toThrow("target or signer differs");

  // Changing or clearing deviceSigner produces a distinct scopeId so recovery
  // never wedges trying to reopen another device's journal row.
  const deviceScopeId = await principalMutationJournalScopeId(deviceScope);
  const otherDeviceScopeId = await principalMutationJournalScopeId({
    ...input.scope,
    deviceSigner: { deviceId: otherDeviceId, fingerprint: deviceFp },
  });
  const rootScopeId = await principalMutationJournalScopeId(input.scope);
  expect(deviceScopeId).not.toBe(otherDeviceScopeId);
  expect(deviceScopeId).not.toBe(rootScopeId);
});
