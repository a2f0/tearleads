import { describe, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { transparencyLogPendingLeaves } from "@tearleads/api-shared/schema";
import { isQueryContainerWriterProjectionsWireResponse } from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import { buildContainerDeleteRequest } from "../../../test/helpers/containers/containerDelete";
import { buildRekeyRequest } from "../../../test/helpers/containers/containerMutationRotations";
import {
  accessManifestFromContainerResponse,
  asVerifiedContainerManifest,
  bootstrapRoot,
  kekStateFromContainerResponse,
} from "../../../test/helpers/keyingWriterProjectionKit";
import {
  createWitnessedTransparencyRouteApp,
  registerActorInTransparencyLog,
  verifyProofEnvelopeInRust,
} from "../../../test/helpers/transparencyProofFixtures";
import { createRouteApp } from "../../routeApp";
import { getDefaultApiServiceRuntime } from "../../services/runtime";
import {
  createChildContainerWithMetadata,
  grantReadGroupToContainer,
  postTransparencyJson,
} from "./transparencyRoute.testFixtures";

describe("Gate 3 Slice 6a R3 polish: writer projection batch isolation", () => {
  test("isolates genuinely sequencer-quarantined leaves and preserves 404 container_not_found when deletion proof is unprovable", async () => {
    const { app, provisioned, witness } =
      await createWitnessedTransparencyRouteApp("s6b-r3-polish", 0xc7);
    const noLogApp = createRouteApp({
      runtime: { ...getDefaultApiServiceRuntime(), transparencyLogId: null },
    });
    const alice = await registerActorInTransparencyLog(app);
    const root = await bootstrapRoot(alice);
    const orgId = asVerifiedContainerManifest(root.bundle).state.organizationId;

    const createChild = (targetApp: typeof app) =>
      createChildContainerWithMetadata({
        actor: alice,
        postJson: (path, body) =>
          postTransparencyJson(targetApp, alice.token, path, body),
        root,
      });

    const expectQuarantinedContainerLeaf = async (containerId: string) => {
      const [row] = await db
        .select({ status: transparencyLogPendingLeaves.status })
        .from(transparencyLogPendingLeaves)
        .where(
          and(
            eq(transparencyLogPendingLeaves.logId, provisioned.logId),
            eq(
              transparencyLogPendingLeaves.objectKey,
              `manifest:container:${orgId}:${containerId}`,
            ),
            eq(transparencyLogPendingLeaves.status, "quarantined"),
          ),
        );
      expect(row?.status).toBe("quarantined");
    };

    const healthy = await createChild(app);

    // 1. Genuine sequencer quarantine (zero manual DB surgery): create a child
    //    outside the active log, then rekey it to epoch 2 through `app`.
    const quarantinedTarget = await createChild(noLogApp);
    await postTransparencyJson(
      app,
      alice.token,
      `/containers/${quarantinedTarget.containerId}/rekey`,
      await buildRekeyRequest({
        parentKekState: root.kekState,
        previous: quarantinedTarget.bundle,
        previousContainerPath: [root.bundle, quarantinedTarget.bundle],
        previousKekState: quarantinedTarget.kek,
        signer: alice,
      }),
      503,
    );
    await expectQuarantinedContainerLeaf(quarantinedTarget.containerId);

    // 2. Deleted group-shared container with genuinely quarantined `purge_proof`:
    //    create & share `doomed` cleanly through `app` (keeping org/group
    //    policies cleanly logged), advance `doomed` one epoch on `noLogApp`,
    //    then delete through `app` so the sequencer quarantines `purge_proof`
    //    (`stale_predecessor`) while `loadContainerDeletionProof` still emits
    //    a deletion proof alongside `404 container_not_found`.
    const doomed = await createChild(app);
    const { mutationResponse: sharedDoomed } = await grantReadGroupToContainer({
      actor: alice,
      app,
      container: doomed,
      groupName: "R3DeletionGroup",
      organizationId: orgId,
      parentKekState: root.kekState,
      plaintextKekFill: 5,
      previousContainerPath: [root.bundle, doomed.bundle],
    });
    const sharedBundle =
      await accessManifestFromContainerResponse(sharedDoomed);
    const sharedKek = await kekStateFromContainerResponse(sharedDoomed);
    const unloggedRekeyJson = await postTransparencyJson(
      noLogApp,
      alice.token,
      `/containers/${doomed.containerId}/rekey`,
      await buildRekeyRequest({
        parentKekState: root.kekState,
        previous: sharedBundle,
        previousContainerPath: [root.bundle, sharedBundle],
        previousKekState: sharedKek,
        signer: alice,
      }),
    );
    const doomedBundle =
      await accessManifestFromContainerResponse(unloggedRekeyJson);
    await postTransparencyJson(
      app,
      alice.token,
      `/containers/${doomed.containerId}/delete`,
      await buildContainerDeleteRequest({
        path: [root.bundle, doomedBundle],
        signer: alice,
      }),
      503,
    );
    await expectQuarantinedContainerLeaf(doomed.containerId);

    // Sanity check: without transparency active, `doomed` DOES carry `deletion`
    // alongside `404 container_not_found`, proving transparency isolation is
    // what stripped `deletion` while preserving `404 container_not_found`.
    const noLogWire = await postTransparencyJson(
      noLogApp,
      alice.token,
      "/containers/writer-projections/query",
      { containerIds: [doomed.containerId], includeDeletionProofs: true },
    );
    expect(noLogWire.results[0]?.deletion).toBeDefined();

    const wire = await postTransparencyJson(
      app,
      alice.token,
      "/containers/writer-projections/query",
      {
        containerIds: [
          healthy.containerId,
          quarantinedTarget.containerId,
          doomed.containerId,
        ],
        includeDeletionProofs: true,
      },
    );
    expect(isQueryContainerWriterProjectionsWireResponse(wire)).toBe(true);
    const healthyItem = wire.results.find(
      (r: { containerId: string }) => r.containerId === healthy.containerId,
    );
    const quarItem = wire.results.find(
      (r: { containerId: string }) =>
        r.containerId === quarantinedTarget.containerId,
    );
    const doomedItem = wire.results.find(
      (r: { containerId: string }) => r.containerId === doomed.containerId,
    );
    expect("projection" in healthyItem).toBe(true);
    expect(quarItem.failure?.status).toBe(409);
    expect(doomedItem.failure).toMatchObject({
      code: "container_not_found",
      status: 404,
    });
    expect(doomedItem.deletion).toBeUndefined();
    await verifyProofEnvelopeInRust({
      envelope: wire.transparencyProof,
      minInclusions: 3,
      provisioned,
      witness,
    });
  });
});
