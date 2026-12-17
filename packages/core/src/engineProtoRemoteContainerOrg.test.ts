import { describe, expect, test } from "bun:test";
import { buildRemoteContainerMutationRequest } from "./engineProtoRemoteContainerMappers";
import { buildRemoteOrgWorkflowRequest } from "./engineProtoRemoteOrgMappers";
import type {
  EngineRemoteJournalSubmissionInput,
  EngineRemoteOrgWorkflowInput,
  EngineRemotePrincipalHeadRefInput,
  EngineRemotePrincipalMemberEnvelopeInput,
  EngineRemotePrincipalSignerInput,
} from "./engineRemoteOrgWorkflowTypes";
import type {
  EngineRemoteContainerMutationBaseInput,
  EngineRemoteContainerMutationInput,
} from "./engineRemoteWorkflowTypes";
import { encodeBase64 } from "./engineWasmCodec";
import { IdentityPinProvenance } from "./generated/tearleads/engine/v1/org_pb";
import {
  RemoteContainerMutationOperation,
  RemoteShareRecipientKind,
} from "./generated/tearleads/engine/v1/remote_pb";
import { RemoteOrgWorkflowOperation } from "./generated/tearleads/engine/v1/remote_types_pb";
import { createPqcClient } from "./index";
import {
  createNativeCoreTransport,
  type NativeEngineHost,
  openNativeMemoryEngine,
} from "./native";

const API_ORIGIN = "https://api.example.test";
const [
  ORG_ID,
  USER_ID,
  DEVICE_ID,
  GROUP_ID,
  CONTAINER_ID,
  CLAIM,
  HEX64_A,
  HEX64_B,
] = [
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
  "33333333-3333-4333-8333-333333333333",
  "44444444-4444-4444-8444-444444444444",
  "55555555-5555-4555-8555-555555555555",
  "container-org-proto-claim-token-0123",
  "a".repeat(64),
  "b".repeat(64),
] as const;

const pqc = createPqcClient(createNativeCoreTransport());
const dsa = pqc.mlDsa87Keygen({ seed: new Uint8Array(32).fill(5) });
const kem = pqc.mlKem1024Keygen({ seed: new Uint8Array(64).fill(6) });
const SIG_PUB_B64 = encodeBase64(dsa.publicKey);
const SIG_SEC_B64 = encodeBase64(dsa.secretKey);
const KEM_PUB_B64 = encodeBase64(kem.publicKey);
const KEK_B64 = encodeBase64(new Uint8Array(32).fill(0x77));

const BASE_CREDS: EngineRemoteContainerMutationBaseInput = {
  author: {
    organizationId: ORG_ID,
    signerDeviceId: DEVICE_ID,
    signerPublicKeyBase64: SIG_PUB_B64,
    signerSecretKeyBase64: SIG_SEC_B64,
    signerUserId: USER_ID,
  },
  knownKeks: { "ep-1": KEK_B64 },
};

const JOURNAL: EngineRemoteJournalSubmissionInput = {
  groupId: GROUP_ID,
  readModelCursor: "cur-1",
  scope: {
    identityTrustDomain: API_ORIGIN,
    organizationId: ORG_ID,
    signingFingerprint: HEX64_A,
    userId: USER_ID,
  },
  signingPublicKeyBase64: SIG_PUB_B64,
  signingSecretKeyBase64: SIG_SEC_B64,
};

const SIGNER: EngineRemotePrincipalSignerInput = {
  deviceId: DEVICE_ID,
  signingPublicKeyBase64: SIG_PUB_B64,
  signingSecretKeyBase64: SIG_SEC_B64,
  userId: USER_ID,
};

const HEAD: EngineRemotePrincipalHeadRefInput = {
  keyEpoch: 1,
  keyFingerprint: HEX64_B,
  principalId: GROUP_ID,
  principalType: "group",
  stateHash: HEX64_A,
  version: 2,
};

const ENVELOPE: EngineRemotePrincipalMemberEnvelopeInput = {
  kemCipherText: "ct",
  memberKeyFingerprint: HEX64_B,
  userDeviceStateHash: HEX64_A,
  userId: USER_ID,
  userKeyEpoch: 1,
  wrappedKey: "wk",
};

function openAuthedHost(): NativeEngineHost {
  const nowMs = Date.now();
  const host = openNativeMemoryEngine();
  host.migrateSchema();
  host.syncInit({
    apiOrigin: API_ORIGIN,
    deviceId: DEVICE_ID,
    userId: USER_ID,
  });
  host.syncSetSession({
    issuedAtMs: nowMs,
    loginWsTicket: { issuedAtMs: nowMs, ticket: "ws-cm-org" },
    token: "tok-cm-org",
    userId: USER_ID,
  });
  host.syncInstallCredentials({
    author: BASE_CREDS.author,
    runtimePeerSeed: "peer-seed-cm-org",
  });
  return host;
}

function runRoundTripCases<T extends { readonly operation: string }>(
  host: NativeEngineHost,
  kind: "remoteContainerMutation" | "remoteOrgWorkflow",
  cases: ReadonlyArray<T>,
  invoke: (input: T) => ReturnType<NativeEngineHost["remoteContainerMutation"]>,
): void {
  for (const input of cases) {
    const status = invoke(input);
    const eff = status.effects.find((e) => e.type === "sendHttp");
    if (eff?.type === "sendHttp") {
      host.syncDeliverHttpError(eff.requestId, `${kind}_rt_abort`, false);
    } else {
      expect(status.lastWorkflowResult).toMatchObject({
        kind,
        operation: input.operation,
      });
    }
  }
}

describe("Typed Protobuf mappers and round-trips for RemoteContainerMutation and RemoteOrgWorkflow", () => {
  test("container mutation mapper preserves security-bearing fields and zeroizes secrets", () => {
    const moveBuilt = buildRemoteContainerMutationRequest({
      ...BASE_CREDS,
      adoptAppliedMove: true,
      claimToken: CLAIM,
      containerId: CONTAINER_ID,
      destinationParentId: ORG_ID,
      operation: "move",
    });
    expect(moveBuilt.request.operation).toBe(
      RemoteContainerMutationOperation.MOVE,
    );
    expect(moveBuilt.request.adoptAppliedMove).toBe(true);
    expect(moveBuilt.secrets).toHaveLength(2);

    const rekeyBuilt = buildRemoteContainerMutationRequest({
      ...BASE_CREDS,
      claimToken: CLAIM,
      keyringEntriesOverride: [],
      operation: "rekey",
      projection: { containerId: CONTAINER_ID },
    });
    expect(rekeyBuilt.request.hasKeyringEntriesOverride).toBe(true);
    expect(rekeyBuilt.request.keyringEntriesOverride).toEqual([]);

    const shareBuilt = buildRemoteContainerMutationRequest({
      ...BASE_CREDS,
      containerId: CONTAINER_ID,
      operation: "share",
      projection: { containerId: CONTAINER_ID },
      readModelCursor: "cur-2",
      recipient: {
        accessLevel: "read",
        kind: "group",
        principalId: GROUP_ID,
      },
    });
    expect(shareBuilt.request.recipient).toEqual({
      accessLevel: "read",
      kind: RemoteShareRecipientKind.GROUP,
      subjectId: GROUP_ID,
    });
    expect(shareBuilt.request.readModelCursor).toBe("cur-2");

    // Later malformed base64 field after an earlier decoded secret throws cleanly.
    expect(() =>
      buildRemoteContainerMutationRequest({
        ...BASE_CREDS,
        claimToken: CLAIM,
        knownKeks: { "ep-bad": "!!!not-base64!!!" },
        operation: "create",
        parentProjection: {},
      }),
    ).toThrow(/canonical base64/i);
  });

  test("org workflow mapper preserves security-bearing fields across operations", () => {
    const profileClear = buildRemoteOrgWorkflowRequest({
      operation: "updateOrgProfile",
      organizationId: ORG_ID,
      profileDocumentId: null,
    });
    expect(profileClear.request.operation).toBe(
      RemoteOrgWorkflowOperation.UPDATE_ORG_PROFILE,
    );
    expect(profileClear.request.clearProfileDocumentId).toBe(true);
    expect(profileClear.request.profileDocumentId).toBeUndefined();

    const membership = buildRemoteOrgWorkflowRequest({
      operation: "updateOrganizationMembership",
      organizationId: ORG_ID,
      syncPaused: true,
    });
    expect(membership.request.syncPaused).toBe(true);

    const twoFa = buildRemoteOrgWorkflowRequest({
      operation: "setRosterTwoFactorRequired",
      organizationId: ORG_ID,
      required: false,
      userId: USER_ID,
    });
    expect(twoFa.request.required).toBe(false);

    const verifiedUser = buildRemoteOrgWorkflowRequest({
      expectedBundleFingerprint: HEX64_A,
      operation: "importVerifiedUser",
      pinOnly: true,
      provenance: "self",
      useCachedPin: true,
      userId: USER_ID,
    });
    expect(verifiedUser.request.provenance).toBe(IdentityPinProvenance.SELF);
    expect(verifiedUser.request.useCachedPin).toBe(true);
    expect(verifiedUser.request.pinOnly).toBe(true);

    const addMember = buildRemoteOrgWorkflowRequest({
      ...JOURNAL,
      containerMutations: [],
      currentMemberTargets: [
        {
          publicKeyBase64: KEM_PUB_B64,
          userDeviceStateHash: HEX64_A,
          userId: USER_ID,
          userKeyEpoch: 1,
        },
      ],
      operation: "addUserToGroup",
      rematerialize: { ...BASE_CREDS, groupKeyRotated: true },
      signer: SIGNER,
      signerEncryptionSecretKeyBase64: KEK_B64,
    });
    expect(addMember.request.hasContainerMutations).toBe(true);
    // journal sk + remat author sk + remat knownKek + signerEncryptionSk + signer sk = 5 secrets
    expect(addMember.secrets).toHaveLength(5);

    const rotation = buildRemoteOrgWorkflowRequest({
      actor: { kind: "enrolledDevice" },
      currentKeyEpoch: 3,
      includeAllMembers: true,
      operation: "flushPersonalOrgRotation",
      organizationId: ORG_ID,
      rootRecoveryPublicKeyBase64: KEM_PUB_B64,
      rootSigningPublicKeyBase64: SIG_PUB_B64,
      userId: USER_ID,
    });
    expect(rotation.request.currentKeyEpoch).toBe(3n);
    expect(rotation.request.includeAllMembers).toBe(true);
  });

  test("all 7 RemoteContainerMutation operations round-trip through NativeEngineHost over Protobuf", () => {
    const host = openAuthedHost();
    try {
      const cases: ReadonlyArray<EngineRemoteContainerMutationInput> = [
        {
          ...BASE_CREDS,
          claimToken: CLAIM,
          containerId: CONTAINER_ID,
          operation: "create",
          parentProjection: {},
        },
        {
          ...BASE_CREDS,
          containerId: CONTAINER_ID,
          operation: "share",
          projection: {},
          recipient: { accessLevel: "read", kind: "user", userId: USER_ID },
        },
        {
          ...BASE_CREDS,
          claimToken: CLAIM,
          containerId: CONTAINER_ID,
          destinationParentId: ORG_ID,
          operation: "move",
        },
        {
          ...BASE_CREDS,
          claimToken: CLAIM,
          operation: "rekey",
          projection: {},
        },
        {
          ...BASE_CREDS,
          claimToken: CLAIM,
          operation: "revoke",
          projection: {},
          subjectId: USER_ID,
          subjectType: "user",
        },
        {
          documentId: CONTAINER_ID,
          localId: "loc-1",
          operation: "verifyDocumentHistory",
        },
        {
          attachments: [
            {
              byteLength: 16,
              contentSha256: HEX64_A,
              mimeType: "text/plain",
              name: "a.txt",
              slotId: "s-1",
            },
          ],
          documentId: CONTAINER_ID,
          localId: "loc-1",
          operation: "recoverDetachedAttachments",
        },
      ];

      runRoundTripCases(host, "remoteContainerMutation", cases, (input) =>
        host.remoteContainerMutation(input),
      );
    } finally {
      host.close();
    }
  });

  test("all 22 RemoteOrgWorkflow operations round-trip through NativeEngineHost over Protobuf", () => {
    const host = openAuthedHost();
    try {
      const cases: ReadonlyArray<EngineRemoteOrgWorkflowInput> = [
        {
          operation: "syncReadModel",
          organizationId: ORG_ID,
          requesterUserId: USER_ID,
        },
        {
          operation: "syncDataUsage",
          organizationId: ORG_ID,
          requesterUserId: USER_ID,
        },
        {
          cursor: "c-1",
          limit: 10,
          operation: "listPendingBlobDeletions",
          organizationId: ORG_ID,
        },
        {
          operation: "policyJournalRecover",
          scope: JOURNAL.scope,
          signingPublicKeyBase64: SIG_PUB_B64,
        },
        {
          operation: "createOrganization",
          organizationId: ORG_ID,
          requestBody: { name: "Acme" },
          rootContainerId: CONTAINER_ID,
          userId: USER_ID,
        },
        {
          operation: "provisionOrganization",
          organizationProfileName: "Acme",
          userId: USER_ID,
        },
        {
          operation: "leaveOrganization",
          organizationId: ORG_ID,
          withdraw: true,
        },
        { operation: "listUserOrganizations" },
        {
          operation: "updateOrganizationMembership",
          organizationId: ORG_ID,
          syncPaused: false,
        },
        { ...JOURNAL, operation: "createGroup", request: { name: "G" } },
        { ...JOURNAL, operation: "deleteGroup", request: {} },
        { ...JOURNAL, operation: "addUserToGroup", request: {} },
        { ...JOURNAL, operation: "removeUserFromGroup", request: {} },
        {
          containerId: CONTAINER_ID,
          operation: "revokeGrant",
          request: {},
        },
        {
          operation: "updateOrgProfile",
          organizationId: ORG_ID,
          profileDocumentId: null,
        },
        {
          operation: "updateRosterEntry",
          organizationId: ORG_ID,
          profileDocumentId: CONTAINER_ID,
          userId: USER_ID,
        },
        {
          operation: "setRosterTwoFactorRequired",
          organizationId: ORG_ID,
          required: true,
          userId: USER_ID,
        },
        {
          expectedReferences: [HEAD],
          operation: "loadPolicyHistory",
          organizationId: ORG_ID,
          principalId: GROUP_ID,
          principalType: "group",
          signers: [{ publicKeyBase64: SIG_PUB_B64, userId: USER_ID }],
        },
        {
          operation: "importVerifiedUser",
          provenance: "observed",
          userId: USER_ID,
        },
        {
          currentMemberEnvelopes: [ENVELOPE],
          expectedEncapsulationPublicKey: KEM_PUB_B64,
          operation: "rewrapPrincipalMemberEnvelopes",
          targets: [
            {
              publicKeyBase64: KEM_PUB_B64,
              userDeviceStateHash: HEX64_A,
              userId: USER_ID,
              userKeyEpoch: 1,
            },
          ],
        },
        {
          operation: "verifyRosterRecipient",
          organizationId: ORG_ID,
          signers: [{ signingPublicKeyBase64: SIG_PUB_B64, userId: USER_ID }],
          userId: USER_ID,
        },
        {
          operation: "flushPersonalOrgRotation",
          organizationId: ORG_ID,
          rootRecoveryPublicKeyBase64: KEM_PUB_B64,
          rootSigningPublicKeyBase64: SIG_PUB_B64,
          userId: USER_ID,
        },
      ];
      expect(cases).toHaveLength(22);

      runRoundTripCases(host, "remoteOrgWorkflow", cases, (input) =>
        host.remoteOrgWorkflow(input),
      );
    } finally {
      host.close();
    }
  });
});
