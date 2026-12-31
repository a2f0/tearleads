import { describe, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  accessEvents,
  organizations,
  userDeviceStates,
  userRootIdentityPops,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_NAME } from "@tearleads/validators/request";
import {
  isCreateOrganizationResponse,
  isRegistrationResponse,
} from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import invariant from "invariant";
import { createOrganizationRequestBody } from "../../../test/helpers/api";
import { authenticate } from "../../../test/helpers/authenticate";
import {
  buildCreateRequest,
  withMetadataDocumentForCreate,
} from "../../../test/helpers/containers/containerCreateRequests";
import { buildContainerDeleteRequest } from "../../../test/helpers/containers/containerDelete";
import { buildRekeyRequest } from "../../../test/helpers/containers/containerMutationRotations";
import { buildReciteRequest } from "../../../test/helpers/containers/containerRecite";
import {
  accessManifestFromContainerResponse,
  bootstrapRoot,
  kekStateFromContainerResponse,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";
import {
  buildRegisteredActorPayload,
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

describe("Gate 3 Slice 6a provisioning proofs and post-commit publish-before-proof resilience", () => {
  test("POST /auth/register and POST /organizations serve Rust-verified proofs and refresh proofs on replay", async () => {
    const { app, provisioned, witness } =
      await createWitnessedTransparencyRouteApp("s6a-prov", 0x81);
    const { actor: user, body: regPayload } =
      await buildRegisteredActorPayload();

    const badHeaderRes = await app.request("/auth/register", {
      body: JSON.stringify(regPayload),
      headers: {
        "Content-Type": "application/json",
        [KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_NAME]: "{not-json",
      },
      method: "POST",
    });
    expect(badHeaderRes.status).toBe(400);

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
    for (const leaf of [
      {
        identityBundleFingerprint: storedPop.identityBundleFingerprint,
        leafKind: "root_identity_pop" as const,
        rootRecoveryKeyFingerprint: storedPop.rootRecoveryKeyFingerprint,
        rootSigningKeyFingerprint: storedPop.rootSigningKeyFingerprint,
        statementHash: storedPop.statementHash,
        userId: storedPop.userId,
      },
      {
        deviceStateVersion: deviceV1.version,
        keyEpoch: deviceV1.keyEpoch,
        leafKind: "user_device_state_head" as const,
        prevHash: deviceV1.prevStateHash,
        stateHash: deviceV1.stateHash,
        userEncryptionKeyFingerprint: deviceV1.userEncryptionKeyFingerprint,
        userId: deviceV1.userId,
      },
    ]) {
      expect(
        regHashes.has((await prepareCanonicalTransparencyLeaf(leaf)).leafHash),
      ).toBe(true);
    }

    await authenticate(user);
    const orgBody = await createOrganizationRequestBody(user);
    const submitOrgAndVerify = async (prev: typeof regBundle) => {
      const seen = {
        root: prev.currentCheckpoint.logRoot,
        size: prev.currentCheckpoint.treeSize,
      };
      const witnessed = {
        root: prev.witnessedCheckpoint.logRoot,
        size: prev.witnessedCheckpoint.treeSize,
      };
      const res = await app.request("/organizations", {
        body: JSON.stringify(orgBody),
        headers: transparencyAuthHeaders(
          user.token,
          {
            [provisioned.logId]: {
              seenTreeSize: seen.size,
              witnessedTreeSize: witnessed.size,
            },
          },
          true,
        ),
        method: "POST",
      });
      expect(res.status, await res.clone().text()).toBe(200);
      const json = await res.json();
      expect(isCreateOrganizationResponse(json)).toBe(true);
      const bundle = await verifyProofEnvelopeInRust({
        envelope: json.transparencyProof,
        minInclusions: 6,
        pinnedSeen: seen,
        pinnedWitnessed: witnessed,
        provisioned,
        witness,
      });
      expect(bundle.currentCheckpoint.treeSize).toBeGreaterThan(seen.size);
      return bundle;
    };

    const orgBundle = await submitOrgAndVerify(regBundle);

    // Advance the log + witness cosignature, then replay POST /organizations
    // and confirm a fresh checkpoint is returned dynamically (never cached).
    await registerActorInTransparencyLog(app);
    await witnessCurrentFrontierForTest(
      provisioned,
      witness,
      new Date("2026-12-29T14:05:00.000Z"),
    );
    const replayBundle = await submitOrgAndVerify(orgBundle);
    expect(replayBundle.witnessedCheckpoint.treeSize).toBeGreaterThan(
      orgBundle.witnessedCheckpoint.treeSize,
    );
  });

  test("post-commit proof failures still publish realtime hints and return 503 across POST /organizations and container mutations", async () => {
    const provisioned = await provisionTestTransparencyLog({
      c2spFillByte: 0x89,
      prefix: "s6a-unwit-org",
    });
    const witness = createTestWitnessTarget("w-s6a-org.example/v1", 0x8a);
    const published: PublishedRealtimeEvent[] = [];
    const recordPublish = async (event: PublishedRealtimeEvent) => {
      published.push(event);
    };
    const baseRuntime = getDefaultApiServiceRuntime();
    const unwitApp = createRouteApp({
      publish: recordPublish,
      runtime: {
        ...baseRuntime,
        eventPublisher: { publish: recordPublish },
        transparencyLogId: provisioned.logId,
        transparencySigningKeys: new Map([
          [provisioned.logId, provisioned.signingKey],
        ]),
      },
    });
    const alice = createTestUser();
    await registerAndAuthenticate(alice);
    const orgBody = await createOrganizationRequestBody(alice);
    const postExpect503 = async (
      path: string,
      payload: unknown,
      expectedTypes: readonly PublishedRealtimeEvent["type"][],
    ) => {
      published.length = 0;
      const res = await unwitApp.request(path, {
        body: JSON.stringify(payload),
        headers: transparencyAuthHeaders(alice.token, undefined, true),
        method: "POST",
      });
      expect(res.status, await res.clone().text()).toBe(503);
      for (const expectedType of expectedTypes) {
        expect(published.some((event) => event.type === expectedType)).toBe(
          true,
        );
      }
    };

    await postExpect503("/organizations", orgBody, ["shared_with_you"]);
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
    await postExpect503(
      `/containers/${rekeyTarget.containerId}/rekey`,
      await buildRekeyRequest({
        parentKekState: root.kekState,
        previous: rekeyTarget.bundle,
        previousContainerPath: [root.bundle, rekeyTarget.bundle],
        previousKekState: rekeyTarget.kek,
        signer: alice,
      }),
      ["container_mutation_created"],
    );

    const reciteTarget = await createUnloggedChild();
    await postExpect503(
      `/containers/${reciteTarget.containerId}/recite`,
      await buildReciteRequest({
        path: [root.bundle, reciteTarget.bundle],
        signer: alice,
      }),
      ["container_mutation_created"],
    );

    const deleteTarget = await createUnloggedChild();
    await postExpect503(
      `/containers/${deleteTarget.containerId}/delete`,
      await buildContainerDeleteRequest({
        path: [root.bundle, deleteTarget.bundle],
        signer: alice,
      }),
      ["access_changed", "container_deleted"],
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
