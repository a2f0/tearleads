import { expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import { PutPrincipalPolicyRequestSchema } from "@tearleads/validators/request";
import {
  CurrentPrincipalMemberEnvelopesResponseSchema,
  OrganizationGroupCurrentStateResponseSchema,
  PrincipalStateExternalAuthorityResponseSchema,
  PrincipalStateResponseSchema,
  ReferencedPrincipalStateResponseSchema,
} from "@tearleads/validators/response";
import { generateKemSeedAndKeyPair } from "../encapsulation/generateKeyPair";
import { normalizeReferencedPrincipalHead } from "../keying/access/accessEvent";
import {
  createPolicySigner,
  policyMember,
} from "../keying/principalPolicy/principalPolicyTestFixtures";
import { toFingerprint } from "../primitives/fingerprint";
import {
  buildPrincipalStateSigningInput,
  computePrincipalStateHash,
  signPrincipalState,
} from "./principalState";
import { verifySignedPrincipalState } from "./principalStateVerification";

// A principal state carries two monotonic counters, its history version and
// its key epoch, and both must stay exact positive safe integers everywhere
// they are signed, hashed, or carried on the wire.
const counters = [
  {
    field: "keyEpoch",
    label: "epoch",
    signingTest: (principalType: string) =>
      `${principalType} key epochs use exact integers across signing and wire contracts`,
    // The member-envelope read reports the key epoch it was sealed under.
    checksMemberEnvelopes: true,
  },
  {
    field: "version",
    label: "version",
    signingTest: (principalType: string) =>
      `${principalType} versions remain exact beyond the former history ceiling`,
    checksMemberEnvelopes: false,
  },
] as const;

type CounterField = (typeof counters)[number]["field"];

function withCounter<T extends Record<CounterField, number>>(
  record: T,
  field: CounterField,
  value: number,
): T {
  return field === "keyEpoch"
    ? { ...record, keyEpoch: value }
    : { ...record, version: value };
}

async function fixture(principalType: "group" | "organization", label: string) {
  const kem = generateKemSeedAndKeyPair();
  const signing = await createPolicySigner(crypto.randomUUID());
  const signerUserId = signing.userId;
  const projection = [policyMember(signing, "admin")];
  const state = await buildPrincipalStateSigningInput({
    principalType,
    principalId: crypto.randomUUID(),
    version: 1,
    prevStateHash: null,
    keyEpoch: 1,
    encapsulationPublicKey: bytesToBase64(kem.publicKey),
    keyFingerprint: await toFingerprint(kem.publicKey),
    members: [{ userId: signerUserId }],
    memberEnvelopes: [],
    projection,
    grants: [],
    payloadCiphertext: `${label}-boundary`,
    externalAuthority: null,
    signedAt: "2026-10-04T12:00:00.000Z",
    signerDeviceId: "root",
    signerUserId,
    signerUserKeyFingerprint: await toFingerprint(signing.signingPublicKey),
  });
  return {
    signing,
    request: {
      state: { ...state, signature: "" },
      encryptedPayload: {
        ciphertext: `${label}-boundary`,
      },
      memberEnvelopes: [],
      projection,
      grants: [],
    },
  };
}

for (const counter of counters) {
  for (const principalType of ["group", "organization"] as const) {
    test(counter.signingTest(principalType), async () => {
      const { request, signing } = await fixture(principalType, counter.label);
      for (const value of [16_384, 16_385, 2 ** 31, Number.MAX_SAFE_INTEGER]) {
        const state = await signPrincipalState(
          withCounter(
            { ...request.state, prevStateHash: "predecessor" },
            counter.field,
            value,
          ),
          signing.signingPrivateKey,
        );
        expect(
          PutPrincipalPolicyRequestSchema.safeParse({ ...request, state })
            .success,
        ).toBe(true);
        expect(
          await verifySignedPrincipalState(state, signing.signingPublicKey),
        ).toBe(true);
        expect(await computePrincipalStateHash(state)).toHaveLength(64);
      }
      for (const value of [
        0,
        -1,
        1.5,
        Number.MAX_SAFE_INTEGER + 1,
        Infinity,
        NaN,
      ]) {
        const state = withCounter(request.state, counter.field, value);
        expect(
          PutPrincipalPolicyRequestSchema.safeParse({ ...request, state })
            .success,
        ).toBe(false);
        await expect(
          signPrincipalState(state, signing.signingPrivateKey),
        ).rejects.toThrow();
        await expect(computePrincipalStateHash(state)).rejects.toThrow();
      }
    });
  }

  test(`principal authority and response references use the same exact ${counter.label} domain`, async () => {
    const { request, signing } = await fixture("organization", counter.label);
    for (const value of [
      16_385,
      Number.MAX_SAFE_INTEGER,
      0,
      -1,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      const valid = Number.isSafeInteger(value) && value > 0;
      const externalAuthority = withCounter(
        {
          principalType: "group" as const,
          principalId: crypto.randomUUID(),
          stateHash: "a".repeat(64),
          version: 3,
          keyEpoch: 1,
          keyFingerprint: request.state.keyFingerprint,
        },
        counter.field,
        value,
      );
      expect(
        OrganizationGroupCurrentStateResponseSchema.safeParse({
          ...externalAuthority,
          memberCount: 1,
        }).success,
      ).toBe(valid);
      if (valid) {
        expect(
          normalizeReferencedPrincipalHead(externalAuthority)[counter.field],
        ).toBe(value);
      } else {
        expect(() =>
          normalizeReferencedPrincipalHead(externalAuthority),
        ).toThrow();
      }
      if (counter.checksMemberEnvelopes) {
        expect(
          CurrentPrincipalMemberEnvelopesResponseSchema.safeParse({
            principalType: "group",
            principalId: externalAuthority.principalId,
            stateHash: externalAuthority.stateHash,
            epoch: value,
            envelopes: [],
          }).success,
        ).toBe(valid);
      }
      const state = { ...request.state, externalAuthority };
      expect(
        PutPrincipalPolicyRequestSchema.safeParse({ ...request, state })
          .success,
      ).toBe(valid);
      expect(
        PrincipalStateExternalAuthorityResponseSchema.safeParse(
          externalAuthority,
        ).success,
      ).toBe(valid);
      expect(
        ReferencedPrincipalStateResponseSchema.safeParse(externalAuthority)
          .success,
      ).toBe(valid);
      expect(
        PrincipalStateResponseSchema.safeParse(
          withCounter(
            {
              ...request.state,
              stateHash: "a".repeat(64),
              createdAt: request.state.signedAt,
            },
            counter.field,
            value,
          ),
        ).success,
      ).toBe(valid);
      if (valid) {
        const signed = await signPrincipalState(
          state,
          signing.signingPrivateKey,
        );
        expect(
          await verifySignedPrincipalState(signed, signing.signingPublicKey),
        ).toBe(true);
      } else {
        await expect(
          signPrincipalState(state, signing.signingPrivateKey),
        ).rejects.toThrow();
      }
    }
  });
}
