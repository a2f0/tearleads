import { expect, test } from "bun:test";
import { createTestUser } from "@tearleads/test-utils";
import {
  type KnownProjectionCitationsRequest,
  MAX_WRITER_PROJECTION_KNOWN_DIRECTORY_HINTS,
} from "@tearleads/validators/request";
import { QueryContainerWriterProjectionsWireResponseSchema } from "@tearleads/validators/response";
import {
  asVerifiedContainerManifest,
  bootstrapRoot,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registerAndAuthenticateUsers } from "../../../test/helpers/principalPolicyReadFixtures";
import { queryContainerWriterProjectionRequest } from "../../../test/helpers/servedWriterProjection";

test("a projection read omits exactly the directory payloads whose states it cites", async () => {
  const owner = createTestUser();
  await registerAndAuthenticateUsers(owner);
  const root = await bootstrapRoot(owner);
  const organizationId = asVerifiedContainerManifest(root.bundle).state
    .organizationId;
  const read = async (knownCitations?: KnownProjectionCitationsRequest) => {
    const response = await queryContainerWriterProjectionRequest(
      root.kekState.containerId,
      owner.token,
      knownCitations === undefined ? undefined : { knownCitations },
    );
    expect(response.status).toBe(200);
    return QueryContainerWriterProjectionsWireResponseSchema.parse(
      await response.json(),
    );
  };
  const full = await read();
  const fullEvidence = full.policyEvidenceByOrganization[organizationId];
  if (!fullEvidence) throw new Error("Expected organization policy evidence");
  const payloads = fullEvidence.organizationPayloads;
  const [directory] = payloads;
  if (!directory?.payload) throw new Error("Expected a directory payload");
  const cited = directory.reference.stateHash;
  // An unknown state hash changes nothing.
  const omitted = await read({ directories: [cited, "0".repeat(64)] });
  const omittedEvidence = omitted.policyEvidenceByOrganization[organizationId];
  if (!omittedEvidence)
    throw new Error("Expected organization policy evidence");
  expect(omittedEvidence.organizationPayloads).toEqual(
    payloads.map((entry) =>
      entry.reference.stateHash === cited ? { ...entry, payload: null } : entry,
    ),
  );
  // The sources, heads and bundles still travel as for any reader.
  expect(omittedEvidence.organization?.head).toEqual(
    fullEvidence.organization?.head,
  );
  expect(omitted.bundles).toEqual(full.bundles);
  expect(omitted.omittedBundles).toEqual([]);
  // A directory hint is not a manifest hint: the same hash under `manifests`
  // omits no payload.
  expect(
    (await read({ manifests: [cited] })).policyEvidenceByOrganization[
      organizationId
    ]?.organizationPayloads,
  ).toEqual(payloads);
  // Exceeding the directory hint bound is rejected at the HTTP boundary.
  const refused = await queryContainerWriterProjectionRequest(
    root.kekState.containerId,
    owner.token,
    {
      knownCitations: {
        directories: Array.from(
          { length: MAX_WRITER_PROJECTION_KNOWN_DIRECTORY_HINTS + 1 },
          (_, index) => index.toString(16).padStart(64, "0"),
        ),
      },
    },
  );
  expect(refused.status).toBe(400);
});
