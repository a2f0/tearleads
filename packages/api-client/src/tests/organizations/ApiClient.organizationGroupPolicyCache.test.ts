import { expect } from "bun:test";
import { HttpResponse, http } from "msw";
import {
  createContainerWriterProjectionResponse,
  createDocumentWriterProjectionResponse,
  createOrganizationGroupRequest,
  createPrincipalPolicyRequest,
} from "../../../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  server,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import { principalPolicyBundleResponseFor } from "../../../test/helpers/principalPolicyPage";
import {
  encodeSingleContainerProjectionBatch,
  encodeSingleDocumentProjectionBatch,
} from "../../../test/helpers/writerProjectionWireTestHelpers";
import { ApiClient } from "../../ApiClient";

const organizationId = "11111111-1111-4111-8111-111111111111";

function groupMutationResponse(
  groupId: string,
  organizationPolicy: ReturnType<typeof principalPolicyBundleResponseFor>,
) {
  return {
    group: {
      createdAt: "2026-05-12T12:00:00.000Z",
      currentState: {
        keyEpoch: 1,
        keyFingerprint: "key-fingerprint",
        memberCount: 1,
        stateHash: "group-state-hash",
        version: 1,
      },
      groupId,
      isBuiltin: false,
      name: "Operators",
      organizationId,
    },
    organizationPolicy: { ...organizationPolicy, containerMutations: [] },
  };
}

async function assertMutationEvictsWriterProjections(
  mutation: "commit" | "create" | "delete",
) {
  const groupRequest = createOrganizationGroupRequest();
  const groupId = groupRequest.groupId;
  const policyRequest = createPrincipalPolicyRequest();
  const organizationPolicy = principalPolicyBundleResponseFor(
    "organization",
    organizationId,
  );
  const groupPolicy = principalPolicyBundleResponseFor("group", groupId);
  let containerProjectionReads = 0;
  let documentProjectionReads = 0;

  server.use(
    http.post(`${apiBaseUrl}/containers/writer-projections/query`, () => {
      containerProjectionReads += 1;
      return HttpResponse.json(
        encodeSingleContainerProjectionBatch(
          createContainerWriterProjectionResponse(),
        ),
      );
    }),
    http.post(`${apiBaseUrl}/documents/writer-projections/query`, () => {
      documentProjectionReads += 1;
      return HttpResponse.json(
        encodeSingleDocumentProjectionBatch(
          createDocumentWriterProjectionResponse(),
        ),
      );
    }),
    http.post(`${apiBaseUrl}/organizations/:organizationId/groups`, () =>
      HttpResponse.json(groupMutationResponse(groupId, organizationPolicy)),
    ),
    http.delete(
      `${apiBaseUrl}/organizations/:organizationId/groups/:groupId`,
      () =>
        HttpResponse.json({
          deleted: true,
          groupId,
          organizationId,
          organizationPolicy: { ...organizationPolicy, containerMutations: [] },
        }),
    ),
    http.put(
      `${apiBaseUrl}/organizations/:organizationId/groups/:groupId/policy-commit`,
      () =>
        HttpResponse.json({
          groupPolicy: { ...groupPolicy, containerMutations: [] },
          organizationPolicy: { ...organizationPolicy, containerMutations: [] },
        }),
    ),
  );

  const client = new ApiClient(apiBaseUrl);
  const readProjections = async () => {
    await client.getContainerWriterProjection("container-1");
    await client.getDocumentWriterProjection("document-1");
  };
  await readProjections();
  await readProjections();
  expect([containerProjectionReads, documentProjectionReads]).toEqual([1, 1]);

  if (mutation === "create") {
    await client.createOrganizationGroup(organizationId, {
      ...groupRequest,
      organizationPolicy: policyRequest,
    });
  } else if (mutation === "commit") {
    await client.commitOrganizationGroupPolicy(organizationId, groupId, {
      groupPolicy: policyRequest,
      organizationPolicy: policyRequest,
    });
  } else {
    await client.deleteOrganizationGroup(organizationId, groupId, {
      organizationPolicy: policyRequest,
    });
  }

  await readProjections();
  expect([containerProjectionReads, documentProjectionReads]).toEqual([2, 2]);
}

for (const mutation of ["create", "commit", "delete"] as const)
  testApiClient(`a group ${mutation} evicts cached writer projections`, () =>
    assertMutationEvictsWriterProjections(mutation),
  );
