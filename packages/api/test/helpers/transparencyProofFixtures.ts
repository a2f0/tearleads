import { db } from "@tearleads/api-shared/postgres";
import { accessManifests } from "@tearleads/api-shared/schema";
import {
  computePrincipalStateHash,
  serializeKeyingCanonicalJson,
  toFingerprint,
} from "@tearleads/crypto";
import {
  verifyC2spCosignatureLine,
  verifyTransparencyCheckpoint,
  verifyTransparencyConsistencyProof,
  verifyTransparencyInclusionProof,
} from "@tearleads/crypto/transparency";
import { base64ToBytes } from "@tearleads/encoding";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_NAME } from "@tearleads/validators/request";
import {
  isRegistrationResponse,
  type TransparencyCheckpointResponse,
  type TransparencyLogProofBundle,
  TransparencyProofEnvelopeSchema,
} from "@tearleads/validators/response";
import invariant from "invariant";
import { getCurrentPrincipalState } from "../../src/access/read/principalStateStore";
import { createRouteApp } from "../../src/routeApp";
import { getDefaultApiServiceRuntime } from "../../src/services/runtime";
import { loadAuthoritativeOrganizationGroupHeads } from "../../src/workflows/organizations/groups/organizationGroupDirectoryValidation";
import { getPrincipalPolicyForStateWithExecutor } from "../../src/workflows/principals/reads/getCurrentPrincipalPolicy";
import {
  C2SP_COSIGNATURE_V1_SIG_TYPE,
  computeC2spKeyId,
} from "../../src/workflows/transparency/c2spNote";
import { signTransparencyLogFrontier } from "../../src/workflows/transparency/checkpointSigner";
import { enqueuePendingTransparencyLeaves } from "../../src/workflows/transparency/pendingQueue";
import {
  createTestWitnessTarget,
  digestTag,
  type ProvisionedTestTransparencyLog,
  provisionTestTransparencyLog,
  witnessCurrentFrontierForTest,
} from "../../src/workflows/transparency/sequencerWitness.testFixtures";
import { createRegistrationRequestBody } from "./api";
import { authenticate } from "./authenticate";
import { withGroupMembershipContainerMutations } from "./organizations/organizationMembershipGrants";
import { signPrincipalStateBundle } from "./principalState";
import {
  type loadDefaultOrganization,
  signDirectoryPolicySuccessor,
} from "./principals/compoundPolicyFixtures";
import { loadVerifiedPrincipalPolicy } from "./principals/principalPolicy";

export function transparencyAuthHeaders(
  token: string,
  knownCheckpoints?: Record<string, unknown>,
  jsonBody = false,
): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    ...(jsonBody ? { "Content-Type": "application/json" } : {}),
    ...(knownCheckpoints === undefined
      ? {}
      : {
          [KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_NAME]:
            JSON.stringify(knownCheckpoints),
        }),
  };
}

function createLoggedTransparencyRouteApp(
  provisioned: ProvisionedTestTransparencyLog,
) {
  return createRouteApp({
    runtime: {
      ...getDefaultApiServiceRuntime(),
      transparencyLogId: provisioned.logId,
      transparencySigningKeys: new Map([
        [provisioned.logId, provisioned.signingKey],
      ]),
    },
  });
}

export async function createWitnessedTransparencyRouteApp(
  prefix: string,
  seedByte: number,
) {
  const provisioned = await provisionTestTransparencyLog({
    c2spFillByte: seedByte,
    prefix,
  });
  const witness = createTestWitnessTarget(
    `w-${prefix}.example/v1`,
    seedByte + 1,
  );
  const t0 = new Date("2026-12-29T13:00:00.000Z");
  await signTransparencyLogFrontier(db, {
    logId: provisioned.logId,
    now: t0,
    signingKey: provisioned.signingKey,
  });
  await witnessCurrentFrontierForTest(provisioned, witness, t0);
  const app = createLoggedTransparencyRouteApp(provisioned);
  return { app, provisioned, witness };
}

export async function buildRegisteredActorPayload() {
  const actor = createTestUser();
  actor.fingerprint = await toFingerprint(actor.signing.signingPublicKey);
  const body = await createRegistrationRequestBody(
    actor.signing.signingPublicKey,
    actor.signing.signingPrivateKey,
    actor.kem.publicKey,
    {
      device: actor.device,
      onGenesisStateHash: (stateHash) => {
        actor.userDeviceStateHash = stateHash;
        actor.userKeyEpoch = 1;
      },
      userKeyEpochSecret: actor.userKeyEpochSecret,
    },
  );
  return { actor, body };
}

export async function registerActorInTransparencyLog(
  app: ReturnType<typeof createRouteApp>,
): Promise<TestUser> {
  const { actor, body } = await buildRegisteredActorPayload();
  const res = await app.request("/auth/register", {
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  if (res.status !== 200) {
    throw new Error(
      `registerActorInTransparencyLog failed with ${res.status}: ${await res.text()}`,
    );
  }
  const registered = await res.json();
  invariant(isRegistrationResponse(registered), "expected register response");
  actor.userId = registered.userId;
  actor.rootContainerId = registered.rootContainerId;
  await authenticate(actor);
  return actor;
}

async function verifyCheckpointInRust(
  checkpoint: TransparencyCheckpointResponse,
  provisioned: ProvisionedTestTransparencyLog,
  witness: ReturnType<typeof createTestWitnessTarget>,
  expectWitness: boolean,
): Promise<void> {
  const verified = await verifyTransparencyCheckpoint({
    checkpointJson: serializeKeyingCanonicalJson(checkpoint),
    expectedLogId: provisioned.logId,
    logMlDsa87PublicKey: provisioned.signingKey.mlDsa87PublicKey,
  });
  if (!verified.ok) {
    throw new Error(verified.error.message);
  }
  if (!expectWitness) {
    return;
  }
  const cosig = checkpoint.witnessCosignatures[0];
  if (!cosig || cosig.witnessId !== witness.target.witnessId) {
    throw new Error("expected matching witness cosignature");
  }
  const keyId = computeC2spKeyId(
    cosig.witnessId,
    C2SP_COSIGNATURE_V1_SIG_TYPE,
    witness.keyPair.publicKey,
  );
  const tsBuf = Buffer.alloc(8);
  tsBuf.writeBigUInt64BE(BigInt(cosig.timestampUnixSeconds));
  const encoded = Buffer.concat([
    Buffer.from(keyId),
    tsBuf,
    Buffer.from(base64ToBytes(cosig.signature)),
  ]).toString("base64");
  const witOk = await verifyC2spCosignatureLine({
    expectedWitnessId: cosig.witnessId,
    line: `\u2014 ${cosig.witnessId} ${encoded}`,
    noteBody: verified.value.c2spNoteBody,
    witnessEd25519PublicKey: witness.keyPair.publicKey,
  });
  if (!witOk.ok) {
    throw new Error(witOk.error.message);
  }
}

async function verifyBundleInclusionsInRust(
  bundle: TransparencyLogProofBundle,
): Promise<void> {
  for (const inclusion of bundle.inclusions) {
    const ok = await verifyTransparencyInclusionProof({
      checkpoint: {
        logId: bundle.logId,
        rootHash: bundle.currentCheckpoint.logRoot,
        treeSize: bundle.currentCheckpoint.treeSize,
      },
      leafHash: inclusion.leafHash,
      proof: {
        auditPath: inclusion.auditPath,
        leafIndex: inclusion.leafIndex,
        treeSize: bundle.currentCheckpoint.treeSize,
        version: 1,
      },
      scheme: "rfc6962_binary",
    });
    if (!ok.ok) {
      throw new Error(`inclusion failed: ${ok.error.message}`);
    }
  }
}

async function verifyConsistencyEdgeInRust(input: {
  readonly currentRoot: string;
  readonly currentSize: number;
  readonly logId: string;
  readonly nodes: readonly string[];
  readonly previousRoot: string;
  readonly previousSize: number;
}): Promise<void> {
  if (input.previousSize <= 0 || input.previousSize >= input.currentSize) {
    return;
  }
  const ok = await verifyTransparencyConsistencyProof({
    checkpoint: {
      logId: input.logId,
      rootHash: input.currentRoot,
      treeSize: input.currentSize,
    },
    previousCheckpoint: {
      logId: input.logId,
      rootHash: input.previousRoot,
      treeSize: input.previousSize,
    },
    proof: {
      nodeHashes: [...input.nodes],
      previousTreeSize: input.previousSize,
      treeSize: input.currentSize,
      version: 1,
    },
    scheme: "rfc6962_binary",
  });
  if (!ok.ok) {
    throw new Error(`consistency failed: ${ok.error.message}`);
  }
}

export async function verifyProofEnvelopeInRust(input: {
  readonly envelope: unknown;
  readonly minInclusions?: number | undefined;
  readonly pinnedSeen?:
    | { readonly root: string; readonly size: number }
    | undefined;
  readonly pinnedWitnessed?:
    | { readonly root: string; readonly size: number }
    | undefined;
  readonly provisioned: ProvisionedTestTransparencyLog;
  readonly witness: ReturnType<typeof createTestWitnessTarget>;
}): Promise<TransparencyLogProofBundle> {
  const parsed = TransparencyProofEnvelopeSchema.parse(input.envelope);
  const bundle = parsed.logs[0];
  if (!bundle || bundle.logId !== input.provisioned.logId) {
    throw new Error("expected proof bundle for provisioned log");
  }
  if (
    input.minInclusions !== undefined &&
    bundle.inclusions.length < input.minInclusions
  ) {
    throw new Error(
      `expected at least ${input.minInclusions} inclusions, got ${bundle.inclusions.length}`,
    );
  }
  await verifyCheckpointInRust(
    bundle.currentCheckpoint,
    input.provisioned,
    input.witness,
    false,
  );
  await verifyCheckpointInRust(
    bundle.witnessedCheckpoint,
    input.provisioned,
    input.witness,
    true,
  );
  await verifyBundleInclusionsInRust(bundle);
  const edges = [
    {
      current: bundle.currentCheckpoint,
      nodes: bundle.witnessConsistencyProof,
      previous: {
        root: bundle.witnessedCheckpoint.logRoot,
        size: bundle.witnessedCheckpoint.treeSize,
      },
    },
    ...(input.pinnedSeen
      ? [
          {
            current: bundle.currentCheckpoint,
            nodes: bundle.clientConsistencyProof,
            previous: input.pinnedSeen,
          },
        ]
      : []),
    ...(input.pinnedWitnessed
      ? [
          {
            current: bundle.witnessedCheckpoint,
            nodes: bundle.clientWitnessConsistencyProof,
            previous: input.pinnedWitnessed,
          },
        ]
      : []),
  ];
  for (const edge of edges) {
    await verifyConsistencyEdgeInRust({
      currentRoot: edge.current.logRoot,
      currentSize: edge.current.treeSize,
      logId: bundle.logId,
      nodes: edge.nodes,
      previousRoot: edge.previous.root,
      previousSize: edge.previous.size,
    });
  }
  return bundle;
}

export async function buildCustomGroupPolicyCommitBody(input: {
  readonly actor: TestUser;
  readonly groupId: string;
  readonly org: Awaited<ReturnType<typeof loadDefaultOrganization>>;
  readonly signedAt: string;
  readonly orgSignedAt: string;
}) {
  const customState = await getCurrentPrincipalState(
    "group",
    input.groupId,
    db,
  );
  invariant(customState, "expected custom group state");
  const customBundle = await getPrincipalPolicyForStateWithExecutor(
    db,
    customState,
  );
  const nextGroupPolicy = await signPrincipalStateBundle({
    encapsulationPublicKey: customState.encapsulationPublicKey,
    externalAuthority: null,
    grants: customBundle.currentGrants,
    keyEpoch: customState.keyEpoch,
    keyFingerprint: customState.keyFingerprint,
    memberEnvelopes: customBundle.currentMemberEnvelopes.envelopes,
    members: customBundle.currentProjection.map(({ userId }) => ({ userId })),
    payloadCiphertext: customBundle.currentPayload.ciphertext,
    prevStateHash: customState.stateHash,
    principalId: input.groupId,
    principalType: "group",
    projection: customBundle.currentProjection,
    signedAt: input.signedAt,
    signerUserId: input.actor.userId,
    signerUserKeyFingerprint: input.actor.fingerprint,
    signingPrivateKey: input.actor.signing.signingPrivateKey,
    version: customState.version + 1,
  });
  const nextGroupHead = {
    keyEpoch: nextGroupPolicy.state.keyEpoch,
    keyFingerprint: nextGroupPolicy.state.keyFingerprint,
    principalId: input.groupId,
    principalType: "group" as const,
    stateHash: await computePrincipalStateHash(nextGroupPolicy.state),
    version: nextGroupPolicy.state.version,
  };
  const currentHeads = await loadAuthoritativeOrganizationGroupHeads({
    executor: db,
    organizationId: input.org.organizationId,
  });
  const { organizationPolicy, previousOrganizationStateHash } =
    await signDirectoryPolicySuccessor({
      actor: input.actor,
      groupHeads: currentHeads.map((head) =>
        head.principalId === input.groupId ? nextGroupHead : head,
      ),
      organization: input.org,
      signedAt: input.orgSignedAt,
    });
  return {
    groupPolicy: await withGroupMembershipContainerMutations({
      actor: input.actor,
      currentPolicy: await loadVerifiedPrincipalPolicy(
        db,
        "group",
        input.groupId,
      ),
      signedState: nextGroupPolicy,
    }),
    organizationPolicy,
    previousGroupStateHash: customState.stateHash,
    previousOrganizationStateHash,
  };
}

export async function createUnwitnessedTransparencyRouteApp(
  prefix: string,
  seedByte: number,
) {
  const provisioned = await provisionTestTransparencyLog({
    c2spFillByte: seedByte,
    prefix,
  });
  return { app: createLoggedTransparencyRouteApp(provisioned), provisioned };
}

export async function seedOverflowContainerManifests(input: {
  readonly count: number;
  readonly extraLeaves?: Parameters<
    typeof enqueuePendingTransparencyLeaves
  >[1]["leaves"];
  readonly logId: string;
  readonly organizationId: string;
  readonly tagPrefix: string;
}) {
  const manifestRows = Array.from({ length: input.count }, (_, index) => ({
    epoch: 1,
    eventHash: digestTag(`${input.tagPrefix}-ev-${index}`),
    grantRoot: "a".repeat(64),
    keyTargetHash: "b".repeat(64),
    manifestHash: digestTag(`${input.tagPrefix}-mf-${index}`),
    objectId: crypto.randomUUID(),
    objectKind: "container" as const,
    organizationId: input.organizationId,
    previousManifestHash: null,
    referencedPrincipalHeads: [],
    referencedUserDeviceHeads: [],
    state: {},
    structuralHash: "c".repeat(64),
    version: 1,
  }));
  await db.insert(accessManifests).values(manifestRows);
  await enqueuePendingTransparencyLeaves(db, {
    leaves: [
      ...manifestRows.map((row) => ({
        epoch: row.epoch,
        leafKind: "access_manifest_head" as const,
        manifestHash: row.manifestHash,
        objectId: row.objectId,
        objectKind: "container" as const,
        organizationId: row.organizationId,
        prevHash: null,
      })),
      ...(input.extraLeaves ?? []),
    ],
    logId: input.logId,
  });
  return manifestRows;
}
