import { expect, test } from "bun:test";
import { ApiClient } from "@tearleads/api-client";
import { buildMaterializedContainerRekeyPlan } from "@tearleads/client-sdk";
import { createTestUser } from "@tearleads/test-utils";
import type { KnownProjectionCitationsRequest } from "@tearleads/validators/request";
import {
  isCitedContainerKekLevel,
  QueryContainerWriterProjectionsWireResponseSchema,
} from "@tearleads/validators/response";
import { createAncestorSdkContext } from "../../../test/helpers/ancestorSdkRepair";
import { createHeldManifestCitations } from "../../../test/helpers/heldManifestCitations";
import { createOwnedTree } from "../../../test/helpers/ownedContainerTree";
import { registerAndAuthenticateUsers } from "../../../test/helpers/principalPolicyReadFixtures";
import {
  decodeServedContainerProjectionItem,
  queryContainerWriterProjectionRequest,
} from "../../../test/helpers/servedWriterProjection";
import { routeApp } from "../../routeApp";

test("cited manifest projections verify rotations while hints never grant access", async () => {
  const tree = await createOwnedTree(0);
  await tree.rotateRoot();
  const device = await createAncestorSdkContext(
    tree.owner,
    tree.organizationId,
  );
  const samples: {
    knownCitations: KnownProjectionCitationsRequest | undefined;
    served: number;
    omitted: number;
    citedLevels: number;
    bytes: number;
  }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const isQuery =
        request.method === "POST" &&
        new URL(request.url).pathname ===
          "/containers/writer-projections/query";
      const requestBody = isQuery
        ? ((await request.clone().json()) as {
            knownCitations?: KnownProjectionCitationsRequest;
          })
        : null;
      const response = await routeApp.fetch(request);
      if (response.ok && isQuery) {
        const body = await response.clone().text();
        const wire = QueryContainerWriterProjectionsWireResponseSchema.parse(
          JSON.parse(body),
        );
        const item = wire.results[0];
        if (!item || "failure" in item) {
          throw new Error("Expected a served container projection");
        }
        samples.push({
          knownCitations: requestBody?.knownCitations,
          served: Object.keys(wire.bundles).length,
          omitted: wire.omittedBundles.length,
          citedLevels: item.projection.containerKeks.filter(
            isCitedContainerKekLevel,
          ).length,
          bytes: body.length,
        });
      }
      return response;
    },
  });
  const client = new ApiClient(server.url.origin);
  client.setAuthToken(tree.owner.token);
  const held = createHeldManifestCitations();
  client.setVerifiedManifestCitations(held.citations);
  const read = async () => {
    client.clearWriterProjectionCaches();
    const projection = await client.getContainerWriterProjection(tree.rootId);
    if (!projection) throw new Error("Expected root projection");
    await buildMaterializedContainerRekeyPlan({
      ...device.common,
      previousProjection: projection,
    });
    held.holdContainer(projection);
    return projection;
  };
  try {
    const first = await read();
    const repeated = await read();
    expect(repeated).toEqual(first);
    expect(samples[0]).toMatchObject({ knownCitations: undefined, omitted: 0 });
    expect(samples[0]?.served).toBeGreaterThan(1);
    // Every bundle and KEK level the device verified is cited, so none
    // travels again.
    expect(samples[1]).toMatchObject({
      served: 0,
      omitted: samples[0]?.served,
      citedLevels: 1,
    });
    expect(samples[1]?.bytes).toBeLessThan((samples[0]?.bytes ?? 0) / 4);
    await tree.rotateRoot();
    const next = await read();
    expect(next.containerKeks[0]?.containerKeyEpoch).toBe(
      (first.containerKeks[0]?.containerKeyEpoch ?? 0) + 1,
    );
    // Only the rotation's new head and its new KEK level travel; the rest of
    // the lineage is held. The held level's digest no longer matches.
    expect(samples[2]).toMatchObject({
      served: 1,
      omitted: samples[0]?.served,
      citedLevels: 0,
    });
    expect(next.containerKeks[0]?.containerManifestHistory).toHaveLength(2);
    const knownCitations = samples[2]?.knownCitations;
    if (!knownCitations) throw new Error("Expected knownCitations");
    const outsider = createTestUser();
    await registerAndAuthenticateUsers(outsider);
    const outsiderResponse = await queryContainerWriterProjectionRequest(
      tree.rootId,
      outsider.token,
      { knownCitations },
    );
    expect(outsiderResponse.status).toBe(200);
    expect(
      decodeServedContainerProjectionItem(await outsiderResponse.json()),
    ).toMatchObject({
      containerId: tree.rootId,
      failure: expect.objectContaining({ status: 403 }),
    });
    expect(
      (
        await queryContainerWriterProjectionRequest(
          tree.rootId,
          tree.owner.token,
          { knownCitations: { manifests: ["not-a-manifest-hash"] } },
        )
      ).status,
    ).toBe(400);
  } finally {
    server.stop(true);
    device.close();
    tree.close();
  }
}, 120_000);
