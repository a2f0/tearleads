import {
  authorUserDeviceState,
  computeUserIdentityBundleFingerprint,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  type PrincipalProjectionMember,
  type PrincipalStateExternalAuthority,
  type PrincipalStateMemberEnvelope,
  toFingerprint,
  type UserDeviceStateBundle,
  type VerifiedContainerAccessManifest,
} from "@tearleads/crypto";
import { signPolicyState } from "@tearleads/crypto/principal-policy-test-fixtures";
import { bytesToBase64 } from "@tearleads/encoding";
import type { MemberIdentityChainUser } from "@tearleads/test-utils";
import {
  buildContainerKekJson,
  createContainerManifestFixture,
  createContainerMaterialId,
  createNoBrickSigner,
  grantUserOnContainer,
  type NoBrickSigner,
} from "./noBrickManifestFixtures";

/**
 * Cryptographic fixtures for `MemberIdentityChain.tla` implementation-trace
 * scenarios: real ML-DSA-87 / ML-KEM-1024 root identities, real signed genesis
 * user device chains, real Organization / Admins / Members policy histories,
 * and a minimal folder manifest used to settle admitted shares cleanly.
 */

export const CHAIN_API_ORIGIN = "https://api.example.test";
export const CHAIN_ORG_ID = "11111111-1111-4111-8111-111111111111";
export const CHAIN_ADMIN_GROUP_ID = "22222222-2222-4222-8222-222222222222";
export const CHAIN_MEMBER_GROUP_ID = "33333333-3333-4333-8333-333333333333";
export const CHAIN_CONTAINER_ID = "44444444-4444-4444-8444-444444444444";
export const CHAIN_NOW_ISO = "2026-04-26T12:00:00.000Z";

const ML_KEM1024_CIPHERTEXT_BYTES = 1568;
const ML_KEM1024_WRAPPED_BYTES = 3168 + 16;

const MODEL_USER_IDS: Readonly<Record<MemberIdentityChainUser, string>> = {
  a: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  b: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  c: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  d: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
};

export interface ChainPerson {
  readonly modelId: MemberIdentityChainUser;
  readonly userId: string;
  readonly identityBundleFingerprint: string;
  readonly signing: {
    readonly publicKey: Uint8Array;
    readonly privateKey: Uint8Array;
    readonly fingerprint: string;
  };
  readonly recovery: {
    readonly publicKey: Uint8Array;
    readonly fingerprint: string;
  };
  readonly device: {
    readonly bundle: UserDeviceStateBundle;
    readonly stateHash: string;
    readonly encryptionKeyFingerprint: string;
  };
}

export interface ChainEventSpec {
  readonly members: readonly MemberIdentityChainUser[];
  readonly admins?: readonly MemberIdentityChainUser[];
  readonly signer: MemberIdentityChainUser;
  readonly useExternalAuthority?: boolean;
}

export interface ChainScenarioSpec {
  readonly admins: readonly MemberIdentityChainUser[];
  readonly history: readonly ChainEventSpec[];
  readonly target: MemberIdentityChainUser;
  readonly linkRoots: readonly MemberIdentityChainUser[];
  readonly observedRoots?: readonly MemberIdentityChainUser[];
  readonly corruptedIdentityFor?: MemberIdentityChainUser;
  readonly corruptedRecoveryFor?: MemberIdentityChainUser;
  readonly missingIdentityFor?: MemberIdentityChainUser;
  readonly omitHistoryVersion?: number;
}

export type SignedPolicyEntry = Awaited<ReturnType<typeof signPolicyState>>;

export interface ChainPeopleSet {
  readonly people: Readonly<Record<MemberIdentityChainUser, ChainPerson>>;
  readonly impostors: Readonly<Record<MemberIdentityChainUser, ChainPerson>>;
}

export interface ChainScenarioArtifacts {
  readonly caller: NoBrickSigner;
  readonly adminsEntry: SignedPolicyEntry;
  readonly membersEntries: readonly SignedPolicyEntry[];
  readonly orgEntry: SignedPolicyEntry;
  readonly folderCreate: VerifiedContainerAccessManifest;
  readonly folderManifest: VerifiedContainerAccessManifest;
  readonly folderKek: Readonly<Record<string, unknown>>;
}

function deviceUuid(
  modelId: MemberIdentityChainUser,
  seedOffset: number,
): string {
  const idx = ["a", "b", "c", "d"].indexOf(modelId) + 1;
  const tag = seedOffset === 0 ? "0" : "1";
  return `1000000${tag}-0000-4000-8000-00000000000${idx}`;
}

async function createChainPerson(
  modelId: MemberIdentityChainUser,
  seedOffset: number,
): Promise<ChainPerson> {
  const userId = MODEL_USER_IDS[modelId];
  const rootSigning = generateSigningSeedAndKeyPair();
  const rootRecovery = generateKemSeedAndKeyPair();
  const deviceSigning = generateSigningSeedAndKeyPair();
  const deviceKem = generateKemSeedAndKeyPair();
  const epochSecret = new Uint8Array(32).fill(
    0x20 + modelId.charCodeAt(0) + seedOffset,
  );
  const authored = await authorUserDeviceState({
    identity: {
      userId,
      rootSigningPublicKey: rootSigning.signingPublicKey,
      rootRecoveryPublicKey: rootRecovery.publicKey,
    },
    progress: null,
    addDevices: [
      {
        deviceId: deviceUuid(modelId, seedOffset),
        signingPublicKey: deviceSigning.signingPublicKey,
        encapsulationPublicKey: deviceKem.publicKey,
        label: null,
        descriptor: null,
      },
    ],
    removeDeviceIds: [],
    keyEpochSecrets: [epochSecret],
    signer: { kind: "root", signingPrivateKey: rootSigning.signingPrivateKey },
    signedAt: CHAIN_NOW_ISO,
  });
  const stateHash = authored.progress.stateHashes[0];
  if (!stateHash) {
    throw new Error(`genesis device chain missing stateHash for ${modelId}`);
  }
  return {
    modelId,
    userId,
    identityBundleFingerprint: await computeUserIdentityBundleFingerprint({
      identityTrustDomain: CHAIN_API_ORIGIN,
      userId,
      signingPublicKey: rootSigning.signingPublicKey,
      encapsulationPublicKey: rootRecovery.publicKey,
    }),
    signing: {
      publicKey: rootSigning.signingPublicKey,
      privateKey: rootSigning.signingPrivateKey,
      fingerprint: await toFingerprint(rootSigning.signingPublicKey),
    },
    recovery: {
      publicKey: rootRecovery.publicKey,
      fingerprint: await toFingerprint(rootRecovery.publicKey),
    },
    device: {
      bundle: authored.bundle,
      stateHash,
      encryptionKeyFingerprint:
        authored.bundle.link.state.userEncryptionKeyFingerprint,
    },
  };
}

export async function createChainPeopleSet(): Promise<ChainPeopleSet> {
  const [a, b, c, d, altA, altB, altC, altD] = await Promise.all([
    createChainPerson("a", 0),
    createChainPerson("b", 0),
    createChainPerson("c", 0),
    createChainPerson("d", 0),
    createChainPerson("a", 10),
    createChainPerson("b", 10),
    createChainPerson("c", 10),
    createChainPerson("d", 10),
  ]);
  return {
    people: { a, b, c, d },
    impostors: { a: altA, b: altB, c: altC, d: altD },
  };
}

function envelopeForPerson(
  person: ChainPerson,
  index: number,
): PrincipalStateMemberEnvelope {
  return {
    userId: person.userId,
    userDeviceStateHash: person.device.stateHash,
    userKeyEpoch: 1,
    memberKeyFingerprint: person.device.encryptionKeyFingerprint,
    kemCipherText: bytesToBase64(
      new Uint8Array(ML_KEM1024_CIPHERTEXT_BYTES).fill(index + 1),
    ),
    wrappedKey: bytesToBase64(
      new Uint8Array(ML_KEM1024_WRAPPED_BYTES).fill(index + 1),
    ),
  };
}

async function signChainEntry(input: {
  readonly principalType: "group" | "organization";
  readonly principalId: string;
  readonly version: number;
  readonly keyEpoch: number;
  readonly prevStateHash: string | null;
  readonly members: readonly ChainPerson[];
  readonly adminIds: ReadonlySet<string>;
  readonly signer: ChainPerson;
  readonly externalAuthority: PrincipalStateExternalAuthority | null;
  readonly payloadCiphertext?: string;
}): Promise<SignedPolicyEntry> {
  const projection: PrincipalProjectionMember[] = input.members.map(
    (person) => ({
      userId: person.userId,
      role: input.adminIds.has(person.userId) ? "admin" : "member",
      identityBundleFingerprint: person.identityBundleFingerprint,
    }),
  );
  return signPolicyState({
    principalType: input.principalType,
    principalId: input.principalId,
    version: input.version,
    keyEpoch: input.keyEpoch,
    prevStateHash: input.prevStateHash,
    members: input.members.map(({ userId }) => ({ userId })),
    memberEnvelopes: input.members.map((person, index) =>
      envelopeForPerson(person, index),
    ),
    projection,
    externalAuthority: input.externalAuthority,
    ...(input.payloadCiphertext !== undefined
      ? { payloadCiphertext: input.payloadCiphertext }
      : {}),
    signer: {
      userId: input.signer.userId,
      identityBundleFingerprint: input.signer.identityBundleFingerprint,
      signingKeyFingerprint: input.signer.signing.fingerprint,
      signingPrivateKey: input.signer.signing.privateKey,
    },
  });
}

function toPrincipalHeadRef(entry: SignedPolicyEntry) {
  return {
    principalType: entry.state.principalType,
    principalId: entry.state.principalId,
    version: entry.state.version,
    keyEpoch: entry.state.keyEpoch,
    stateHash: entry.state.stateHash,
    keyFingerprint: entry.state.keyFingerprint,
  };
}

export function servedPolicyJson(
  entries: readonly SignedPolicyEntry[],
  afterVersion: number,
  omitHistoryVersion?: number,
) {
  const current = entries.at(-1);
  if (!current) {
    throw new Error("policy must have at least one entry");
  }
  const previousAll = entries.slice(0, -1).map((entry) => entry.entry);
  const cutCount =
    omitHistoryVersion !== undefined &&
    omitHistoryVersion >= 2 &&
    omitHistoryVersion <= entries.length
      ? omitHistoryVersion - 1
      : null;
  if (cutCount !== null && afterVersion >= cutCount) {
    return {
      status: 404,
      payload: {
        error: `missing history page at version ${omitHistoryVersion}`,
      },
    };
  }
  const previousStates =
    cutCount !== null
      ? previousAll.slice(afterVersion, cutCount)
      : previousAll.slice(afterVersion);
  return {
    status: 200,
    payload: {
      principalType: current.state.principalType,
      principalId: current.state.principalId,
      currentState: current.state,
      currentPayload: current.payload,
      currentProjection: current.entry.projection,
      currentGrants: [],
      currentMemberEnvelopes: {
        principalType: current.state.principalType,
        principalId: current.state.principalId,
        stateHash: current.state.stateHash,
        epoch: current.state.keyEpoch,
        envelopes: current.memberEnvelopes,
      },
      previousStates,
      historyPage: {
        afterVersion,
        nextAfterVersion: cutCount,
      },
    },
  };
}

export async function buildChainScenarioArtifacts(
  peopleSet: ChainPeopleSet,
  spec: ChainScenarioSpec,
): Promise<ChainScenarioArtifacts> {
  const { people } = peopleSet;
  const caller = await createNoBrickSigner("u-caller");
  const adminPeople = spec.admins.map((u) => people[u]);
  const adminFirst = adminPeople[0];
  if (!adminFirst) {
    throw new Error("scenario must have at least one admin");
  }
  const adminsEntry = await signChainEntry({
    principalType: "group",
    principalId: CHAIN_ADMIN_GROUP_ID,
    version: 1,
    keyEpoch: 1,
    prevStateHash: null,
    members: adminPeople,
    adminIds: new Set(adminPeople.map((p) => p.userId)),
    signer: adminFirst,
    externalAuthority: null,
  });
  const adminsHeadRef: PrincipalStateExternalAuthority = {
    principalType: "group",
    principalId: CHAIN_ADMIN_GROUP_ID,
    version: adminsEntry.state.version,
    keyEpoch: adminsEntry.state.keyEpoch,
    stateHash: adminsEntry.state.stateHash,
    keyFingerprint: adminsEntry.state.keyFingerprint,
  };

  const membersEntries: SignedPolicyEntry[] = [];
  for (const [index, event] of spec.history.entries()) {
    const prev = membersEntries.at(-1) ?? null;
    const version = index + 1;
    const eventMembers = event.members.map((u) => people[u]);
    const adminSet = new Set(
      (event.admins ?? event.members).map((u) => people[u].userId),
    );
    membersEntries.push(
      await signChainEntry({
        principalType: "group",
        principalId: CHAIN_MEMBER_GROUP_ID,
        version,
        keyEpoch: version,
        prevStateHash: prev?.state.stateHash ?? null,
        members: eventMembers,
        adminIds: adminSet,
        signer: people[event.signer],
        externalAuthority: event.useExternalAuthority ? adminsHeadRef : null,
      }),
    );
  }
  const membersHead = membersEntries.at(-1);
  if (!membersHead) {
    throw new Error("scenario history cannot be empty");
  }

  const descriptorJson = JSON.stringify({
    version: 2,
    organizationId: CHAIN_ORG_ID,
    adminGroupId: CHAIN_ADMIN_GROUP_ID,
    memberGroupId: CHAIN_MEMBER_GROUP_ID,
    groupHeads: [
      toPrincipalHeadRef(adminsEntry),
      toPrincipalHeadRef(membersHead),
    ],
  });
  const orgEntry = await signChainEntry({
    principalType: "organization",
    principalId: CHAIN_ORG_ID,
    version: 1,
    keyEpoch: 1,
    prevStateHash: null,
    members: adminPeople,
    adminIds: new Set(adminPeople.map((p) => p.userId)),
    signer: adminFirst,
    externalAuthority: null,
    payloadCiphertext: bytesToBase64(new TextEncoder().encode(descriptorJson)),
  });

  const containerKeyEpochId = await createContainerMaterialId(
    CHAIN_CONTAINER_ID,
    1,
  );
  const targetPerson = people[spec.target];
  const folderCreate = await createContainerManifestFixture({
    containerId: CHAIN_CONTAINER_ID,
    containerKeyEpochId,
    directGrants: [
      { accessLevel: "admin", subjectId: caller.userId, subjectType: "user" },
    ],
    organizationId: CHAIN_ORG_ID,
    referencedUserDeviceHeads: [caller.referencedUserDeviceHead],
    signer: caller.keyPair,
    signerUserId: caller.userId,
  });
  const targetAsSubject: NoBrickSigner = {
    kemFingerprint: targetPerson.recovery.fingerprint,
    kemKeyPair: {
      publicKey: targetPerson.recovery.publicKey,
      secretKey: new Uint8Array(0),
    },
    keyPair: {
      signingPublicKey: targetPerson.signing.publicKey,
      signingPrivateKey: targetPerson.signing.privateKey,
    },
    referencedUserDeviceHead: {
      keyFingerprint: targetPerson.device.encryptionKeyFingerprint,
      userDeviceStateHash: targetPerson.device.stateHash,
      userId: targetPerson.userId,
      userKeyEpoch: 1,
    },
    signingFingerprint: targetPerson.signing.fingerprint,
    userId: targetPerson.userId,
  };
  const folderManifest = await grantUserOnContainer({
    accessLevel: "read",
    cited: [folderCreate.manifestHash],
    previous: folderCreate,
    signer: caller,
    subject: targetAsSubject,
  });
  const folderKek = await buildContainerKekJson(
    {
      createdBy: folderCreate,
      head: folderManifest,
      history: [folderCreate],
      keyEpoch: 1,
      parentKeyEpochId: null,
    },
    new Map([[caller.userId, caller]]),
    new Map(),
  );
  return {
    caller,
    adminsEntry,
    membersEntries,
    orgEntry,
    folderCreate,
    folderManifest,
    folderKek,
  };
}
