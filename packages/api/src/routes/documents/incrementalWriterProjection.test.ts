import { expect, test } from "bun:test";
import { createTestUser } from "@tearleads/test-utils";
import type { KnownProjectionCitationsRequest } from "@tearleads/validators/request";
import {
  isCitedContainerKekLevel,
  QueryDocumentWriterProjectionsWireResponseSchema,
} from "@tearleads/validators/response";
import { createCitingDevice } from "../../../test/helpers/citingDevice";
import {
  createPureApiChild,
  rekeyPureApiContainer,
} from "../../../test/helpers/containers/pureApiContainerOps";
import {
  createPureApiDocument,
  linkPureApiDocument,
} from "../../../test/helpers/documents/pureApiDocumentOps";
import { bootstrapRoot } from "../../../test/helpers/keyingWriterProjectionKit";
import { registerAndAuthenticateUsers } from "../../../test/helpers/principalPolicyReadFixtures";
import { routeApp } from "../../routeApp";

test("real document projections cite held manifests through links, rotations and cold recovery", async () => {
  const owner = createTestUser();
  await registerAndAuthenticateUsers(owner);
  const root = await bootstrapRoot(owner);
  const recitedContainerIds: string[] = [];
  const samples: {
    hinted: boolean;
    served: number;
    omitted: number;
    documentHistory: number;
    citedLevels: number;
    levels: number;
  }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const pathname = new URL(request.url).pathname;
      if (/^\/containers\/[^/]+\/recite$/.test(pathname)) {
        recitedContainerIds.push(pathname);
      }
      const isDocumentQuery =
        request.method === "POST" &&
        pathname === "/documents/writer-projections/query";
      const requestBody = isDocumentQuery
        ? ((await request.clone().json()) as {
            knownCitations?: KnownProjectionCitationsRequest;
          })
        : null;
      const response = await routeApp.fetch(request);
      if (response.ok && isDocumentQuery) {
        const wire = QueryDocumentWriterProjectionsWireResponseSchema.parse(
          await response.clone().json(),
        );
        const item = wire.results[0];
        if (!item || "failure" in item) {
          throw new Error("Expected a served document projection");
        }
        const kc = requestBody?.knownCitations;
        const hinted = Boolean(
          kc &&
            ((kc.manifests?.length ?? 0) > 0 ||
              (kc.kekLevels?.length ?? 0) > 0 ||
              (kc.directories?.length ?? 0) > 0),
        );
        samples.push({
          hinted,
          served: Object.keys(wire.bundles).length,
          omitted: wire.omittedBundles.length,
          documentHistory: item.projection.documentManifestHistory.length,
          citedLevels: item.projection.authorizingContainerPaths
            .flatMap((path) => path.containerKeks)
            .filter(isCitedContainerKekLevel).length,
          levels: item.projection.authorizingContainerPaths.flatMap(
            (path) => path.containerKeks,
          ).length,
        });
      }
      return response;
    },
  });
  const signIn = () =>
    createCitingDevice({ origin: server.url.origin, token: owner.token });
  const device = signIn();
  try {
    const created = await createPureApiDocument({
      containerId: root.kekState.containerId,
      owner,
    });
    const linkChild = async () => {
      const childId = await createPureApiChild(
        owner,
        root.kekState.containerId,
      );
      await linkPureApiDocument({
        documentId: created.documentId,
        owner,
        targetContainerId: childId,
      });
    };
    const read = async (reader = device) => {
      const projection = await reader.readDocument(created.documentId);
      reader.holdDocument(projection);
      return projection;
    };
    await linkChild();
    const first = await read();
    expect(first.authorizingContainerPaths).toHaveLength(2);
    expect(
      first.documentManifestContainerPaths.some((path) => path.length > 1),
    ).toBe(true);
    const repeated = await read();
    expect(repeated.documentManifest).toEqual(first.documentManifest);
    expect(samples[0]?.hinted).toBe(false);
    expect(samples[1]?.hinted).toBe(true);
    expect(samples[1]?.omitted).toBe(samples[0]?.served);
    expect(samples[1]?.served).toBe(0);
    // Every authorizing path's KEK level is held, so each travels as a digest.
    expect(samples[1]?.citedLevels).toBe(samples[1]?.levels);
    expect(samples[1]?.levels).toBeGreaterThan(0);
    await linkChild();
    const grown = await read();
    expect(grown.authorizingContainerPaths).toHaveLength(3);
    expect(grown.documentManifestHistory).toHaveLength(2);
    expect(samples[2]?.documentHistory).toBe(2);
    expect(samples[2]?.omitted).toBeGreaterThan(0);
    expect(
      await rekeyPureApiContainer(owner, root.kekState.containerId),
    ).not.toBeNull();
    const rotated = await read();
    expect(rotated.contentKeyBundleStale).toBe(true);
    expect(samples[3]?.omitted).toBeGreaterThan(0);
    // The rotated root's level is new; levels below it may still be held.
    expect(samples[3]?.citedLevels).toBeLessThan(samples[3]?.levels ?? 0);
    const recovered = await read(signIn());
    expect(samples).toHaveLength(5);
    expect(recitedContainerIds).toEqual([]);
    expect(samples.at(-1)?.hinted).toBe(false);
    expect(samples.at(-1)?.omitted).toBe(0);
    expect(samples.at(-1)?.citedLevels).toBe(0);
    expect(samples.at(-1)?.served).toBeGreaterThan(samples[3]?.served ?? 0);
    expect(recovered.documentManifest).toEqual(rotated.documentManifest);
    expect(recovered.policyEvidence).toEqual(rotated.policyEvidence);
  } finally {
    server.stop(true);
  }
}, 120_000);
