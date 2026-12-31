import { describe, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { transparencyLogPendingLeaves } from "@tearleads/api-shared/schema";
import { isQueryContainerWriterProjectionsWireResponse } from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import {
  buildCreateRequest,
  withMetadataDocumentForCreate,
} from "../../../test/helpers/containers/containerCreateRequests";
import { buildContainerDeleteRequest } from "../../../test/helpers/containers/containerDelete";
import {
  buildRekeyRequest,
  loadPrincipalPoliciesForContainerPaths,
} from "../../../test/helpers/containers/containerMutationRotations";
import {
  accessManifestFromContainerResponse,
  asVerifiedContainerManifest,
  bootstrapRoot,
  kekStateFromContainerResponse,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { createGroupRequest } from "../../../test/helpers/organizations/organizationGroup";
import { loadVerifiedPrincipalPolicy } from "../../../test/helpers/principals/principalPolicy";
import {
  buildManagedGroupGrantMutation,
  signGroupSuccessor,
  submitSuccessor,
} from "../../../test/helpers/principals/rotatedReadGroupGrant";
import {
  createWitnessedTransparencyRouteApp,
  registerActorInTransparencyLog,
  transparencyAuthHeaders,
  verifyProofEnvelopeInRust,
} from "../../../test/helpers/transparencyProofFixtures";
import { createRouteApp } from "../../routeApp";
import { getDefaultApiServiceRuntime } from "../../services/runtime";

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

    const createChild = async (targetApp: typeof app) => {
      const containerId = crypto.randomUUID();
      const res = await targetApp.request(
        "/containers/with-metadata-document",
        {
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
        },
      );
      expect(res.status, await res.clone().text()).toBe(200);
      const created = await res.json();
      return {
        bundle: await accessManifestFromContainerResponse(created.container),
        containerId,
        kek: await kekStateFromContainerResponse(created.container),
      };
    };

    const healthy = await createChild(app);

    // 1. Genuine sequencer quarantine (zero manual DB surgery): create a child
    //    outside the active log, then rekey it to epoch 2 through `app`.
    const quarantinedTarget = await createChild(noLogApp);
    const rekeyRes = await app.request(
      `/containers/${quarantinedTarget.containerId}/rekey`,
      {
        body: JSON.stringify(
          await buildRekeyRequest({
            parentKekState: root.kekState,
            previous: quarantinedTarget.bundle,
            previousContainerPath: [root.bundle, quarantinedTarget.bundle],
            previousKekState: quarantinedTarget.kek,
            signer: alice,
          }),
        ),
        headers: transparencyAuthHeaders(alice.token, undefined, true),
        method: "POST",
      },
    );
    expect(rekeyRes.status, await rekeyRes.clone().text()).toBe(503);
    const [quarantinedManifestRow] = await db
      .select({ status: transparencyLogPendingLeaves.status })
      .from(transparencyLogPendingLeaves)
      .where(
        and(
          eq(transparencyLogPendingLeaves.logId, provisioned.logId),
          eq(
            transparencyLogPendingLeaves.objectKey,
            `manifest:container:${orgId}:${quarantinedTarget.containerId}`,
          ),
          eq(transparencyLogPendingLeaves.status, "quarantined"),
        ),
      );
    expect(quarantinedManifestRow?.status).toBe("quarantined");

    // 2. Deleted group-shared container with genuinely quarantined `purge_proof`:
    //    create & share `doomed` cleanly through `app` (keeping org/group
    //    policies cleanly logged), advance `doomed` one epoch on `noLogApp`,
    //    then delete through `app` so the sequencer quarantines `purge_proof`
    //    (`stale_predecessor`) while `loadContainerDeletionProof` still emits
    //    a deletion proof alongside `404 container_not_found`.
    const doomed = await createChild(app);
    const readGroupId = crypto.randomUUID();
    const grpRes = await app.request(`/organizations/${orgId}/groups`, {
      body: JSON.stringify(
        await createGroupRequest({
          actor: alice,
          groupId: readGroupId,
          includeActorAsAdmin: true,
          name: "R3DeletionGroup",
        }),
      ),
      headers: transparencyAuthHeaders(alice.token, undefined, true),
      method: "POST",
    });
    expect(grpRes.status).toBe(200);
    const groupPolicy = await loadVerifiedPrincipalPolicy(
      db,
      "group",
      readGroupId,
    );
    const grantedGroup = await signGroupSuccessor({
      actor: alice,
      current: groupPolicy,
      grants: [{ accessLevel: "read", containerId: doomed.containerId }],
    });
    const prevPath = [root.bundle, doomed.bundle];
    const sharedDoomed = await submitSuccessor({
      actor: alice,
      containerMutation: await buildManagedGroupGrantMutation({
        accessLevel: "read",
        actor: alice,
        container: {
          bundle: doomed.bundle,
          kekState: doomed.kek,
          plaintextKek: new Uint8Array(32).fill(5),
        },
        parentKekState: root.kekState,
        policy: grantedGroup.policy,
        previousContainerPath: prevPath,
        principalPolicies: await loadPrincipalPoliciesForContainerPaths([
          prevPath,
        ]),
      }),
      groupId: readGroupId,
      organizationId: orgId,
      request: (path, init) => app.request(path, init),
      successor: grantedGroup,
    });
    const sharedBundle =
      await accessManifestFromContainerResponse(sharedDoomed);
    const sharedKek = await kekStateFromContainerResponse(sharedDoomed);
    const unloggedRekeyRes = await noLogApp.request(
      `/containers/${doomed.containerId}/rekey`,
      {
        body: JSON.stringify(
          await buildRekeyRequest({
            parentKekState: root.kekState,
            previous: sharedBundle,
            previousContainerPath: [root.bundle, sharedBundle],
            previousKekState: sharedKek,
            signer: alice,
          }),
        ),
        headers: transparencyAuthHeaders(alice.token, undefined, true),
        method: "POST",
      },
    );
    expect(unloggedRekeyRes.status, await unloggedRekeyRes.clone().text()).toBe(
      200,
    );
    const doomedBundle = await accessManifestFromContainerResponse(
      await unloggedRekeyRes.json(),
    );
    const delRes = await app.request(
      `/containers/${doomed.containerId}/delete`,
      {
        body: JSON.stringify(
          await buildContainerDeleteRequest({
            path: [root.bundle, doomedBundle],
            signer: alice,
          }),
        ),
        headers: transparencyAuthHeaders(alice.token, undefined, true),
        method: "POST",
      },
    );
    expect(delRes.status, await delRes.clone().text()).toBe(503);
    const [quarantinedPurgeRow] = await db
      .select({ status: transparencyLogPendingLeaves.status })
      .from(transparencyLogPendingLeaves)
      .where(
        and(
          eq(transparencyLogPendingLeaves.logId, provisioned.logId),
          eq(
            transparencyLogPendingLeaves.objectKey,
            `manifest:container:${orgId}:${doomed.containerId}`,
          ),
          eq(transparencyLogPendingLeaves.status, "quarantined"),
        ),
      );
    expect(quarantinedPurgeRow?.status).toBe("quarantined");

    // Sanity check: without transparency active, `doomed` DOES carry `deletion`
    // alongside `404 container_not_found`, proving transparency isolation is
    // what stripped `deletion` while preserving `404 container_not_found`.
    const noLogQueryRes = await noLogApp.request(
      "/containers/writer-projections/query",
      {
        body: JSON.stringify({
          containerIds: [doomed.containerId],
          includeDeletionProofs: true,
        }),
        headers: transparencyAuthHeaders(alice.token, undefined, true),
        method: "POST",
      },
    );
    expect(noLogQueryRes.status).toBe(200);
    const noLogWire = await noLogQueryRes.json();
    expect(noLogWire.results[0]?.deletion).toBeDefined();

    const queryRes = await app.request("/containers/writer-projections/query", {
      body: JSON.stringify({
        containerIds: [
          healthy.containerId,
          quarantinedTarget.containerId,
          doomed.containerId,
        ],
        includeDeletionProofs: true,
      }),
      headers: transparencyAuthHeaders(alice.token, undefined, true),
      method: "POST",
    });
    expect(queryRes.status, await queryRes.clone().text()).toBe(200);
    const wire = await queryRes.json();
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
