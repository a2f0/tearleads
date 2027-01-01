import { expect, test } from "bun:test";
import { computePrincipalStatePayloadCiphertextHash } from "@tearleads/crypto";
import type { KnownProjectionCitationsRequest } from "@tearleads/validators/request";
import { QueryContainerWriterProjectionsWireResponseSchema } from "@tearleads/validators/response";
import { createCitingDevice } from "../../../test/helpers/citingDevice";
import { advanceStoredOrganizationPolicy } from "../../../test/helpers/principals/compoundPolicyFixtures";
import { setupOwnerWithRecoveredRootAndOrganizationPolicy } from "../../../test/helpers/principals/principalRouteFixtures";
import { routeApp } from "../../routeApp";

test("container projections serve policy successors over cited manifests and recover cold without them", async () => {
  const { organization, organizationId, owner, root } =
    await setupOwnerWithRecoveredRootAndOrganizationPolicy();
  let previous = organization.currentState;
  const advance = async () => {
    previous = await advanceStoredOrganizationPolicy({
      organization,
      organizationId,
      previous,
      signingPrivateKey: owner.signing.signingPrivateKey,
    });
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
  const signIn = () =>
    createCitingDevice({ origin: server.url.origin, token: owner.token });
  const device = signIn();
  const read = async (reader = device) => {
    const projection = await reader.readContainer(root.kekState.containerId);
    for (const entry of projection.policyEvidence.organizationPayloads) {
      const actualHash = await computePrincipalStatePayloadCiphertextHash(
        entry.payload.ciphertext,
      );
      if (actualHash !== previous.payloadCiphertextHash) {
        throw Object.assign(new Error("Directory payload hash mismatch"), {
          code: "object_mismatch",
        });
      }
    }
    reader.holdContainer(projection);
    return projection;
  };
  try {
    const first = await read();
    const repeated = await read();
    expect(repeated.policyEvidence).toEqual(first.policyEvidence);
    expect(samples[0]?.hinted).toBe(false);
    expect(samples[1]?.hinted).toBe(true);
    expect(samples[1]?.omitted).toBeGreaterThan(0);
    expect(samples[1]?.bytes).toBeLessThan(samples[0]?.bytes ?? 0);
    await advance();
    const next = await read();
    expect(next.policyEvidence.organization?.head.version).toBe(
      previous.version,
    );
    expect(next.policyEvidence.organization).not.toHaveProperty(
      "previousStates",
    );
    // The new policy head and its directory payload travel; the unchanged
    // container manifests stay cited.
    expect(samples[2]?.omitted).toBe(samples[1]?.omitted);
    expect(samples[2]?.bytes).toBeLessThan(samples[0]?.bytes ?? 0);
    const recovered = await read(signIn());
    expect(recovered.policyEvidence).toEqual(next.policyEvidence);
    expect(samples[3]?.hinted).toBe(false);
    expect(samples[3]?.omitted).toBe(0);
    // Tampered successor directory payload fails hash verification.
    tamper = true;
    await expect(read()).rejects.toMatchObject({
      code: "object_mismatch",
    });
    tamper = false;
    // Hints carry no authority: a cited read after the refusal succeeds.
    await read();
    expect(samples.at(-1)?.hinted).toBe(true);
    expect(preparations).toBeGreaterThan(0);
    console.info("Cited policy projection bytes", JSON.stringify(samples));
  } finally {
    server.stop(true);
  }
}, 120_000);
