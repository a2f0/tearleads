import { describe, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  accessEvents,
  organizations,
  userDeviceStates,
  userRootIdentityPops,
} from "@tearleads/api-shared/schema";
import { toFingerprint } from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import { KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_NAME } from "@tearleads/validators/request";
import {
  isCreateOrganizationResponse,
  isRegistrationResponse,
} from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import invariant from "invariant";
import {
  createOrganizationRequestBody,
  createRegistrationRequestBody,
} from "../../../test/helpers/api";
import { authenticate } from "../../../test/helpers/authenticate";
import {
  buildCreateRequest,
  withMetadataDocumentForCreate,
} from "../../../test/helpers/containerCreateRequests";
import { buildContainerDeleteRequest } from "../../../test/helpers/containerDelete";
import { buildRekeyRequest } from "../../../test/helpers/containerMutationRotations";
import { buildReciteRequest } from "../../../test/helpers/containerRecite";
import {
  accessManifestFromContainerResponse,
  bootstrapRoot,
  kekStateFromContainerResponse,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";
import {
  createWitnessedTransparencyRouteApp,
  registerActorInTransparencyLog,
  transparencyAuthHeaders,
  verifyProofEnvelopeInRust,
} from "../../../test/helpers/transparencyProofFixtures";
import type { PublishedRealtimeEvent } from "../../realtime/publishedRealtimeEvents";
import { createRouteApp } from "../../routeApp";
import { getDefaultApiServiceRuntime } from "../../services/runtime";
import { signTransparencyLogFrontier } from "../../workflows/transparency/checkpointSigner";
import { prepareCanonicalTransparencyLeaf } from "../../workflows/transparency/leafValidate";
import {
  createTestWitnessTarget,
  provisionTestTransparencyLog,
  witnessCurrentFrontierForTest,
} from "../../workflows/transparency/sequencerWitness.testFixtures";

function knownHeader(
  logId: string,
  seen: { readonly size: number },
  witnessed: { readonly size: number },
) {
  return {
    [logId]: { seenTreeSize: seen.size, witnessedTreeSize: witnessed.size },
  };
}

describe("Gate 3 Slice 6a provisioning proofs and post-commit publish-before-proof resilience", () => {
  test("POST /auth/register and POST /organizations serve Rust-verified proofs and refresh proofs on replay", async () => {
    const { app, provisioned, witness } =
      await createWitnessedTransparencyRouteApp("s6a-prov", 0x81);
    const user = createTestUser();
    user.fingerprint = await toFingerprint(user.signing.signingPublicKey);
    const regPayload = await createRegistrationRequestBody(
      user.signing.signingPublicKey,
      user.signing.signingPrivateKey,
      user.kem.publicKey,
      {
        device: user.device,
        onGenesisStateHash: (stateHash) => {
          user.userDeviceStateHash = stateHash;
          user.userKeyEpoch = 1;
        },
        userKeyEpochSecret: user.userKeyEpochSecret,
      },
    );

    // Malformed X-Tearleads-Known-Checkpoints returns 400 before registration.
    const badHeaderRes = await app.request("/auth/register", {
      body: JSON.stringify(regPayload),
      headers: {
        "Content-Type": "application/json",
        [KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_NAME]: "{not-json",
      },
      method: "POST",
    });
    expect(badHeaderRes.status).toBe(400);

    // 1. POST /auth/register returns 200 with verified transparencyProof covering
    //    root_identity_pop, user_device_state_head, 3 genesis policies, manifests, and DEKs.
    const regRes = await app.request("/auth/register", {
      body: JSON.stringify(regPayload),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    expect(regRes.status, await regRes.clone().text()).toBe(200);
    const regBody = await regRes.json();
    invariant(
      isRegistrationResponse(regBody),
      "expected registration response",
    );
    user.userId = regBody.userId;
    user.rootContainerId = regBody.rootContainerId;
    const regBundle = await verifyProofEnvelopeInRust({
      envelope: regBody.transparencyProof,
      minInclusions: 8,
      provisioned,
      witness,
    });
    const regHashes = new Set(regBundle.inclusions.map((i) => i.leafHash));
    const [[storedPop], [deviceV1]] = await Promise.all([
      db
        .select()
        .from(userRootIdentityPops)
        .where(eq(userRootIdentityPops.userId, user.userId)),
      db
        .select()
        .from(userDeviceStates)
        .where(
          and(
            eq(userDeviceStates.userId, user.userId),
            eq(userDeviceStates.version, 1),
          ),
        ),
    ]);
    invariant(storedPop && deviceV1, "expected registered PoP and device v1");
    const preparedPop = await prepareCanonicalTransparencyLeaf({
      identityBundleFingerprint: storedPop.identityBundleFingerprint,
      leafKind: "root_identity_pop",
      rootRecoveryKeyFingerprint: storedPop.rootRecoveryKeyFingerprint,
      rootSigningKeyFingerprint: storedPop.rootSigningKeyFingerprint,
      statementHash: storedPop.statementHash,
      userId: storedPop.userId,
    });
    expect(regHashes.has(preparedPop.leafHash)).toBe(true);
    const preparedDevice = await prepareCanonicalTransparencyLeaf({
      deviceStateVersion: deviceV1.version,
      keyEpoch: deviceV1.keyEpoch,
      leafKind: "user_device_state_head",
      prevHash: deviceV1.prevStateHash,
      stateHash: deviceV1.stateHash,
      userEncryptionKeyFingerprint: deviceV1.userEncryptionKeyFingerprint,
      userId: deviceV1.userId,
    });
    expect(regHashes.has(preparedDevice.leafHash)).toBe(true);

    // 2. POST /organizations returns 200 with consistency proof from pinned checkpoint.
    await authenticate(user);
    const orgBody = await createOrganizationRequestBody(user);
    const pin1Seen = {
      root: regBundle.currentCheckpoint.logRoot,
      size: regBundle.currentCheckpoint.treeSize,
    };
    const pin1Wit = {
      root: regBundle.witnessedCheckpoint.logRoot,
      size: regBundle.witnessedCheckpoint.treeSize,
    };
    const orgRes = await app.request("/organizations", {
      body: JSON.stringify(orgBody),
      headers: transparencyAuthHeaders(
        user.token,
        knownHeader(provisioned.logId, pin1Seen, pin1Wit),
        true,
      ),
      method: "POST",
    });
    expect(orgRes.status, await orgRes.clone().text()).toBe(200);
    const orgJson = await orgRes.json();
    expect(isCreateOrganizationResponse(orgJson)).toBe(true);
    const orgBundle = await verifyProofEnvelopeInRust({
      envelope: orgJson.transparencyProof,
      minInclusions: 6,
      pinnedSeen: pin1Seen,
      pinnedWitnessed: pin1Wit,
      provisioned,
      witness,
    });
    expect(orgBundle.currentCheckpoint.treeSize).toBeGreaterThan(pin1Seen.size);

    // Advance the log with another actor + fresh witness cosignature, then replay
    // the exact same POST /organizations request and confirm a fresh checkpoint
    // is returned dynamically (never frozen inside the replay cache).
    await registerActorInTransparencyLog(app);
    await witnessCurrentFrontierForTest(
      provisioned,
      witness,
      new Date("2026-12-29T14:05:00.000Z"),
    );
    const pin2Seen = {
      root: orgBundle.currentCheckpoint.logRoot,
      size: orgBundle.currentCheckpoint.treeSize,
    };
    const pin2Wit = {
      root: orgBundle.witnessedCheckpoint.logRoot,
      size: orgBundle.witnessedCheckpoint.treeSize,
    };
    const replayRes = await app.request("/organizations", {
      body: JSON.stringify(orgBody),
      headers: transparencyAuthHeaders(
        user.token,
        knownHeader(provisioned.logId, pin2Seen, pin2Wit),
        true,
      ),
      method: "POST",
    });
    expect(replayRes.status, await replayRes.clone().text()).toBe(200);
    const replayJson = await replayRes.json();
    const replayBundle = await verifyProofEnvelopeInRust({
      envelope: replayJson.transparencyProof,
      minInclusions: 6,
      pinnedSeen: pin2Seen,
      pinnedWitnessed: pin2Wit,
      provisioned,
      witness,
    });
    expect(replayBundle.currentCheckpoint.treeSize).toBeGreaterThan(
      pin2Seen.size,
    );
    expect(replayBundle.witnessedCheckpoint.treeSize).toBeGreaterThan(
      pin2Wit.size,
    );
  });

  test("post-commit proof failures still publish realtime hints and return 503 across POST /organizations and container mutations", async () => {
    // 1. Unwitnessed active log: POST /organizations commits and publishes
    //    shared_with_you before failing with 503; once witnessed, replay returns 200.
    const provisioned = await provisionTestTransparencyLog({
      c2spFillByte: 0x89,
      prefix: "s6a-unwit-org",
    });
    const witness = createTestWitnessTarget("w-s6a-org.example/v1", 0x8a);
    const published: PublishedRealtimeEvent[] = [];
    const baseRuntime = getDefaultApiServiceRuntime();
    const unwitApp = createRouteApp({
      publish: async (event) => {
        published.push(event);
      },
      runtime: {
        ...baseRuntime,
        eventPublisher: {
          publish: async (event) => {
            published.push(event);
          },
        },
        transparencyLogId: provisioned.logId,
        transparencySigningKeys: new Map([
          [provisioned.logId, provisioned.signingKey],
        ]),
      },
    });
    const alice = createTestUser();
    await registerAndAuthenticate(alice);
    const orgBody = await createOrganizationRequestBody(alice);
    const firstOrgRes = await unwitApp.request("/organizations", {
      body: JSON.stringify(orgBody),
      headers: transparencyAuthHeaders(alice.token, undefined, true),
      method: "POST",
    });
    expect(firstOrgRes.status).toBe(503);
    expect(
      published.some(
        (event) =>
          event.type === "shared_with_you" && event.userId === alice.userId,
      ),
    ).toBe(true);
    expect(
      await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, orgBody.organizationId)),
    ).toHaveLength(1);

    await signTransparencyLogFrontier(db, {
      logId: provisioned.logId,
      now: new Date("2026-12-29T14:10:00.000Z"),
      signingKey: provisioned.signingKey,
    });
    await witnessCurrentFrontierForTest(
      provisioned,
      witness,
      new Date("2026-12-29T14:10:00.000Z"),
    );
    const retryOrgRes = await unwitApp.request("/organizations", {
      body: JSON.stringify(orgBody),
      headers: transparencyAuthHeaders(alice.token, undefined, true),
      method: "POST",
    });
    expect(retryOrgRes.status, await retryOrgRes.clone().text()).toBe(200);
    await verifyProofEnvelopeInRust({
      envelope: (await retryOrgRes.json()).transparencyProof,
      minInclusions: 6,
      provisioned,
      witness,
    });

    // 2. Quarantined post-commit container mutations (created outside the active
    //    log, so successor leaves have unknown prevHash -> sequencer quarantine)
    //    still publish realtime hints and return 503 (never 409).
    const root = await bootstrapRoot(alice);
    const noLogApp = createRouteApp({
      runtime: { ...baseRuntime, transparencyLogId: null },
    });
    const createUnloggedChild = async () => {
      const containerId = crypto.randomUUID();
      const res = await noLogApp.request("/containers/with-metadata-document", {
        body: JSON.stringify(
          await withMetadataDocumentForCreate({
            container: await buildCreateRequest({
              containerId,
              parent: root.bundle,
              parentKekState: root.kekState,
              signer: alice,
            }),
            parent: root.bundle,
            signer: alice,
          }),
        ),
        headers: transparencyAuthHeaders(alice.token, undefined, true),
        method: "POST",
      });
      expect(res.status).toBe(200);
      const created = await res.json();
      return {
        bundle: await accessManifestFromContainerResponse(created.container),
        containerId,
        kek: await kekStateFromContainerResponse(created.container),
      };
    };

    const rekeyTarget = await createUnloggedChild();
    published.length = 0;
    const rekeyRes = await unwitApp.request(
      `/containers/${rekeyTarget.containerId}/rekey`,
      {
        body: JSON.stringify(
          await buildRekeyRequest({
            parentKekState: root.kekState,
            previous: rekeyTarget.bundle,
            previousContainerPath: [root.bundle, rekeyTarget.bundle],
            previousKekState: rekeyTarget.kek,
            signer: alice,
          }),
        ),
        headers: transparencyAuthHeaders(alice.token, undefined, true),
        method: "POST",
      },
    );
    expect(rekeyRes.status, await rekeyRes.clone().text()).toBe(503);
    expect(
      published.some((event) => event.type === "container_mutation_created"),
    ).toBe(true);

    const reciteTarget = await createUnloggedChild();
    published.length = 0;
    const reciteRes = await unwitApp.request(
      `/containers/${reciteTarget.containerId}/recite`,
      {
        body: JSON.stringify(
          await buildReciteRequest({
            path: [root.bundle, reciteTarget.bundle],
            signer: alice,
          }),
        ),
        headers: transparencyAuthHeaders(alice.token, undefined, true),
        method: "POST",
      },
    );
    expect(reciteRes.status, await reciteRes.clone().text()).toBe(503);
    expect(
      published.some((event) => event.type === "container_mutation_created"),
    ).toBe(true);

    const deleteTarget = await createUnloggedChild();
    published.length = 0;
    const deleteRes = await unwitApp.request(
      `/containers/${deleteTarget.containerId}/delete`,
      {
        body: JSON.stringify(
          await buildContainerDeleteRequest({
            path: [root.bundle, deleteTarget.bundle],
            signer: alice,
          }),
        ),
        headers: transparencyAuthHeaders(alice.token, undefined, true),
        method: "POST",
      },
    );
    expect(deleteRes.status, await deleteRes.clone().text()).toBe(503);
    expect(published.some((event) => event.type === "access_changed")).toBe(
      true,
    );
    expect(published.some((event) => event.type === "container_deleted")).toBe(
      true,
    );
    const [deletedEvent] = await db
      .select({ eventHash: accessEvents.eventHash })
      .from(accessEvents)
      .where(
        and(
          eq(accessEvents.objectKind, "container"),
          eq(accessEvents.objectId, deleteTarget.containerId),
          eq(accessEvents.eventType, "container.delete"),
        ),
      );
    expect(deletedEvent).toBeDefined();
  });
});
