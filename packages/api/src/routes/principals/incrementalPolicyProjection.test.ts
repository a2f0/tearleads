import { expect, test } from "bun:test";
import { ApiClient } from "@tearleads/api-client";
import { db } from "@tearleads/api-shared/postgres";
import { buildMaterializedContainerRekeyPlan } from "@tearleads/client-sdk";
import { createTestUser } from "@tearleads/test-utils";
import type { KnownProjectionCitationsRequest } from "@tearleads/validators/request";
import {
  PrincipalPolicyBundleResponseSchema,
  QueryContainerWriterProjectionsWireResponseSchema,
} from "@tearleads/validators/response";
import { createAncestorSdkContext } from "../../../test/helpers/ancestorSdkRepair";
import { createHeldManifestCitations } from "../../../test/helpers/heldManifestCitations";
import { bootstrapRoot } from "../../../test/helpers/keyingWriterProjectionKit";
import {
  getPolicy,
  registerAndAuthenticateUsers,
} from "../../../test/helpers/principalPolicyReadFixtures";
import {
  signPrincipalStateBundle,
  storePrincipalState,
} from "../../../test/helpers/principalState";
import { recoverRegisteredRootKek } from "../../../test/helpers/registeredRootKek";
import { replaceCurrentPrincipalMemberEnvelopesInTransaction } from "../../access/write/principalMemberEnvelopes";
import { routeApp } from "../../routeApp";

test("real SDK verifies policy successors over cited manifests and recovers cold without them", async () => {
  const owner = createTestUser();
  await registerAndAuthenticateUsers(owner);
  const root = await recoverRegisteredRootKek({
    owner,
    root: await bootstrapRoot(owner),
  });
  const organizationId = Reflect.get(root.bundle.manifest, "organizationId");
  if (typeof organizationId !== "string")
    throw new Error("Missing organization");
  const organization = PrincipalPolicyBundleResponseSchema.parse(
    await (await getPolicy(owner, "organization", organizationId)).json(),
  );
  let previous = organization.currentState;
  const advance = async () => {
    const successor = await signPrincipalStateBundle({
      ...previous,
      version: previous.version + 1,
      prevStateHash: previous.stateHash,
      payloadCiphertext: organization.currentPayload.ciphertext,
      members: organization.currentProjection.map(({ userId }) => ({ userId })),
      projection: organization.currentProjection,
      grants: organization.currentGrants,
      memberEnvelopes: organization.currentMemberEnvelopes.envelopes,
      signingPrivateKey: owner.signing.signingPrivateKey,
    });
    const stored = await storePrincipalState(successor, db);
    await db.transaction((tx) =>
      replaceCurrentPrincipalMemberEnvelopesInTransaction(
        {
          principalType: "organization",
          principalId: organizationId,
          stateHash: stored.stateHash,
          envelopes: organization.currentMemberEnvelopes.envelopes,
        },
        tx,
      ),
    );
    previous = { ...previous, ...successor.state, stateHash: stored.stateHash };
  };
  for (let index = 0; index < 32; index++) await advance();
  const samples: { bytes: number; hinted: boolean; omitted: number }[] = [];
  let tamper = false;
  let preparations = 0;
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
      if (response.status === 202) preparations += 1;
      if (!isQuery || response.status !== 200) return response;
      const text = await response.clone().text();
      const value = QueryContainerWriterProjectionsWireResponseSchema.parse(
        JSON.parse(text),
      );
      const kc = requestBody?.knownCitations;
      const hinted = Boolean(
        kc &&
          ((kc.manifests?.length ?? 0) > 0 ||
            (kc.kekLevels?.length ?? 0) > 0 ||
            (kc.directories?.length ?? 0) > 0),
      );
      samples.push({
        bytes: new TextEncoder().encode(text).length,
        hinted,
        omitted: value.omittedBundles.length,
      });
      if (tamper) {
        const evidence = value.policyEvidenceByOrganization[organizationId];
        if (!evidence?.organization) throw new Error("Missing policy evidence");
        const directory = evidence.organizationPayloads[0];
        if (!directory?.payload) throw new Error("Missing directory payload");
        directory.payload.ciphertext += " ";
        return Response.json(value);
      }
      return response;
    },
  });
  const client = new ApiClient(server.url.origin);
  client.setAuthToken(owner.token);
  const held = createHeldManifestCitations();
  client.setVerifiedManifestCitations(held.citations);
  const device = await createAncestorSdkContext(owner, organizationId);
  const cold = await createAncestorSdkContext(owner, organizationId);
  const read = async (apiClient: ApiClient, context = device) => {
    apiClient.clearWriterProjectionCaches();
    const projection = await apiClient.getContainerWriterProjection(
      root.kekState.containerId,
    );
    if (!projection) throw new Error("Missing projection");
    const plan = await buildMaterializedContainerRekeyPlan({
      ...context.common,
      previousProjection: projection,
    });
    if (apiClient === client) held.holdContainer(projection);
    return { projection, plan };
  };
  try {
    const first = await read(client);
    const repeated = await read(client);
    expect(repeated.projection.policyEvidence).toEqual(
      first.projection.policyEvidence,
    );
    expect(samples[0]?.hinted).toBe(false);
    expect(samples[1]?.hinted).toBe(true);
    expect(samples[1]?.omitted).toBeGreaterThan(0);
    expect(samples[1]?.bytes).toBeLessThan(samples[0]?.bytes ?? 0);
    await advance();
    const next = await read(client);
    expect(next.projection.policyEvidence.organization?.head.version).toBe(
      previous.version,
    );
    expect(next.projection.policyEvidence.organization).not.toHaveProperty(
      "previousStates",
    );
    // The new policy head and its directory payload travel; the unchanged
    // container manifests stay cited.
    expect(samples[2]?.omitted).toBe(samples[1]?.omitted);
    expect(samples[2]?.bytes).toBeLessThan(samples[0]?.bytes ?? 0);
    const freshClient = new ApiClient(server.url.origin);
    freshClient.setAuthToken(owner.token);
    const recovered = await read(freshClient, cold);
    expect(recovered.projection.policyEvidence).toEqual(
      next.projection.policyEvidence,
    );
    expect(samples[3]?.hinted).toBe(false);
    expect(samples[3]?.omitted).toBe(0);
    // Warm signature caches must never make a tampered successor acceptable.
    client.setAuthToken(null);
    client.setAuthToken(owner.token);
    tamper = true;
    await expect(read(client)).rejects.toMatchObject({
      code: "object_mismatch",
    });
    tamper = false;
    // Hints carry no authority: a cited read after re-authentication still
    // verifies every bundle it rebuilds.
    client.setAuthToken(null);
    client.setAuthToken(owner.token);
    await read(client);
    expect(samples.at(-1)?.hinted).toBe(true);
    expect(preparations).toBeGreaterThan(0);
    console.info("Cited policy projection bytes", JSON.stringify(samples));
  } finally {
    server.stop(true);
    device.close();
    cold.close();
  }
}, 120_000);
