import { expect } from "bun:test";
import {
  committedReadModelDelta,
  type OrganizationReadModelDeltaResponse,
} from "@tearleads/validators/response";
import { HttpResponse } from "msw";
import {
  createContainerMutationRequest,
  createContainerMutationResponse,
} from "../../../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  type CapturedHttpCall,
  recordedRoute,
  server,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import { ApiClient } from "../../ApiClient";

const organizationId = "11111111-1111-4111-8111-111111111111";
const containerId = "22222222-2222-4222-8222-222222222222";

const readModel: OrganizationReadModelDeltaResponse = {
  version: 6,
  mode: "delta",
  organizationId,
  nextCursor: "cursor-2",
  hasMore: false,
  currentUser: { isOrgAdmin: true },
  lanes: { grants: { organizationId, grants: [] } },
};

function stubShareReadModel(delta: OrganizationReadModelDeltaResponse) {
  const calls: CapturedHttpCall[] = [];
  server.use(
    recordedRoute("post", "/containers/:containerId/share", calls, () =>
      HttpResponse.json({
        ...createContainerMutationResponse(),
        readModel: delta,
      }),
    ),
  );
  return calls;
}

testApiClient(
  "a share sends the held read-model cursor and returns the delta it carries",
  async () => {
    const calls = stubShareReadModel(readModel);

    const client = new ApiClient(apiBaseUrl);
    const held = await client.shareContainerResult(
      containerId,
      createContainerMutationRequest(),
      { readModelCursor: "opaque+/=cursor", reportErrors: false },
    );
    const unheld = await client.shareContainerResult(
      containerId,
      createContainerMutationRequest(),
      { reportErrors: false },
    );

    expect(held.ok && held.data.readModel).toEqual(readModel);
    expect(unheld.ok).toBe(true);
    expect(calls.map((call) => call.url)).toEqual([
      `${apiBaseUrl}/containers/${containerId}/share?readModelCursor=opaque%2B%2F%3Dcursor`,
      `${apiBaseUrl}/containers/${containerId}/share`,
    ]);
  },
);

testApiClient(
  "a share acknowledgement stands without the delta it carries",
  async () => {
    stubShareReadModel({ ...readModel, organizationId: containerId });

    const result = await new ApiClient(apiBaseUrl).shareContainerResult(
      containerId,
      createContainerMutationRequest(),
      { readModelCursor: "cursor-1", reportErrors: false },
    );

    // The receipt validates on its own; the malformed delta is refused only
    // where a client would apply it.
    expect(result.ok).toBe(true);
    expect(
      result.ok &&
        committedReadModelDelta(result.data.readModel, organizationId),
    ).toBeUndefined();
    expect(committedReadModelDelta(readModel, organizationId)).toBe(readModel);
    expect(committedReadModelDelta(readModel, containerId)).toBeUndefined();
  },
);
