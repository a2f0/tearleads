import { createHash } from "node:crypto";
import {
  computePrincipalStateHash,
  computeUserIdentityBundleFingerprint,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type {
  PrincipalProjectionMemberRequest,
  PutPrincipalPolicyRequest,
} from "@tearleads/validators/request";
import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import {
  type EngineGroupHead,
  type EnginePolicySigner,
  policyHeadFromBundle,
} from "./engineOrgPolicyBuilders";
import {
  type EngineResolvedUserTarget,
  encodeEngineOrgAuthorityDescriptor,
} from "./enginePolicyResolution";
import {
  signEnginePolicyRequest,
  wrapPrincipalSecretForTargets,
} from "./enginePrincipalPolicySigning";

/** The organization that every commit in groupCommitVectors.test.ts starts from. */

const uuidOf = (d: string) =>
  `${d.repeat(8)}-${d.repeat(4)}-4${d.repeat(3)}-8${d.repeat(3)}-${d.repeat(12)}`;

export const [ORG, ADMINS, MEMBERS, TEAM, CONTAINER] = [
  uuidOf("1"),
  uuidOf("2"),
  uuidOf("3"),
  uuidOf("4"),
  uuidOf("5"),
];
export const [ALICE, BOB, CAROL] = [uuidOf("a"), uuidOf("b"), uuidOf("c")];
export const OTHER_CONTAINER = "0fffffff-ffff-4fff-8fff-ffffffffffff";
const TRUST_DOMAIN = "https://api.example.test";
export const SIGNED_AT = "2026-04-01T12:00:00.000Z";

export const sha256 = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest();

let stream = { counter: 0, label: "", rest: new Uint8Array() };

/** Starts the entropy of one step: SHA-256 over `label:0`, `label:1`, ... */
export function entropy(label: string): void {
  stream = { counter: 0, label, rest: new Uint8Array() };
}

export function fill(out: Uint8Array): void {
  for (let i = 0; i < out.length; i += 1) {
    if (stream.rest.length === 0) {
      stream.rest = new Uint8Array(sha256(`${stream.label}:${stream.counter}`));
      stream.counter += 1;
    }
    out[i] = stream.rest[0] ?? 0;
    stream.rest = stream.rest.subarray(1);
  }
}

export interface User {
  readonly secretKey: Uint8Array;
  readonly signer: EnginePolicySigner;
  readonly target: EngineResolvedUserTarget;
}

export async function makeUser(userId: string, keyEpoch = 1): Promise<User> {
  entropy(`identity/${userId}`);
  const signing = generateSigningSeedAndKeyPair();
  const root = generateKemSeedAndKeyPair();
  entropy(`user-key/${userId}/${keyEpoch}`);
  const kem = generateKemSeedAndKeyPair();
  const publicKeyBase64 = bytesToBase64(kem.publicKey);
  const keyFingerprint = await toFingerprint(kem.publicKey);
  const signingFingerprint = await toFingerprint(signing.signingPublicKey);
  return {
    secretKey: kem.secretKey,
    signer: {
      deviceId: "root",
      signingFingerprint,
      signingPrivateKey: signing.signingPrivateKey,
      signingPublicKey: signing.signingPublicKey,
      userId,
    },
    target: {
      deviceSigners: [],
      encapsulationKeyFingerprint: await toFingerprint(root.publicKey),
      encapsulationPublicKeyBase64: bytesToBase64(root.publicKey),
      identityBundleFingerprint: await computeUserIdentityBundleFingerprint({
        encapsulationPublicKey: root.publicKey,
        identityTrustDomain: TRUST_DOMAIN,
        signingPublicKey: signing.signingPublicKey,
        userId,
      }),
      keyFingerprint,
      publicKeyBase64,
      signingKeyFingerprint: signingFingerprint,
      signingPublicKeyBase64: bytesToBase64(signing.signingPublicKey),
      userDeviceStateHash: sha256(
        `device-state/${userId}/${keyEpoch}`,
      ).toString("hex"),
      userId,
      userKeyEpoch: keyEpoch,
    },
  };
}

export async function bundleOf(
  request: PutPrincipalPolicyRequest,
): Promise<PrincipalPolicyBundleResponse> {
  const stateHash = await computePrincipalStateHash(request.state);
  const { principalId, principalType } = request.state;
  return {
    currentGrants: request.grants,
    currentMemberEnvelopes: {
      envelopes: request.memberEnvelopes,
      epoch: request.state.keyEpoch,
      principalId,
      principalType,
      stateHash,
    },
    currentPayload: { ciphertext: request.encryptedPayload.ciphertext },
    currentProjection: request.projection,
    currentState: { ...request.state, createdAt: SIGNED_AT, stateHash },
    previousStates: [],
  } as PrincipalPolicyBundleResponse;
}

const member = (
  user: User,
  role: "admin" | "member",
): PrincipalProjectionMemberRequest => ({
  identityBundleFingerprint: user.target.identityBundleFingerprint,
  role,
  userId: user.target.userId,
});

/** The directory every case starts from, or the state a commit leaves. */
export interface Directory {
  readonly admins: PrincipalPolicyBundleResponse;
  readonly members: PrincipalPolicyBundleResponse;
  readonly org: PrincipalPolicyBundleResponse;
  readonly team: PrincipalPolicyBundleResponse | null;
}

async function firstPolicy(input: {
  readonly externalAuthority: EngineGroupHead | null;
  readonly label: string;
  readonly payloadCiphertext: string;
  readonly principalId: string;
  readonly principalType: "group" | "organization";
  readonly role: "admin" | "member";
  readonly user: User;
}): Promise<PrincipalPolicyBundleResponse> {
  entropy(input.label);
  const kem = generateKemSeedAndKeyPair();
  return bundleOf(
    await signEnginePolicyRequest({
      encapsulationPublicKey: bytesToBase64(kem.publicKey),
      externalAuthority: input.externalAuthority,
      grants: [],
      keyEpoch: 1,
      keyFingerprint: await toFingerprint(kem.publicKey),
      memberEnvelopes: await wrapPrincipalSecretForTargets(kem.secretKey, [
        input.user.target,
      ]),
      payloadCiphertext: input.payloadCiphertext,
      prevStateHash: null,
      principalId: input.principalId,
      principalType: input.principalType,
      projection: [member(input.user, input.role)],
      signer: input.user.signer,
    }),
  );
}

export const groupHead = (
  bundle: PrincipalPolicyBundleResponse,
): EngineGroupHead => ({
  ...policyHeadFromBundle(bundle),
  principalType: "group",
});

export async function firstDirectory(alice: User): Promise<Directory> {
  const admins = await firstPolicy({
    externalAuthority: null,
    label: "first/admins",
    payloadCiphertext: "admins-payload",
    principalId: ADMINS,
    principalType: "group",
    role: "admin",
    user: alice,
  });
  const members = await firstPolicy({
    externalAuthority: groupHead(admins),
    label: "first/members",
    payloadCiphertext: "members-payload",
    principalId: MEMBERS,
    principalType: "group",
    role: "member",
    user: alice,
  });
  const org = await firstPolicy({
    externalAuthority: null,
    label: "first/org",
    payloadCiphertext: encodeEngineOrgAuthorityDescriptor({
      adminGroupId: ADMINS,
      groupHeads: [groupHead(members), groupHead(admins)],
      memberGroupId: MEMBERS,
      organizationId: ORG,
      version: 2,
    }),
    principalId: ORG,
    principalType: "organization",
    role: "admin",
    user: alice,
  });
  return { admins, members, org, team: null };
}
