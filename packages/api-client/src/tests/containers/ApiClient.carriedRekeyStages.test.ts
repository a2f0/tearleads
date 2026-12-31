import { expect } from "bun:test";
import { HttpResponse, http } from "msw";
import {
  createContainerMutationRequest,
  createContainerMutationResponse,
} from "../../../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  type CapturedHttpCall,
  captureHttpCall,
  server,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import { ApiClient } from "../../ApiClient";

const STAGE_ID = "11111111-1111-4111-8111-111111111111";
const ORGANIZATION_ID = "22222222-2222-4222-8222-222222222222";
const TARGET_CONTAINER_ID = "33333333-3333-4333-8333-333333333333";
const CHILD_CONTAINER_ID = "44444444-4444-4444-8444-444444444444";

function stageStatus(overrides?: Record<string, unknown>) {
  return {
    expectedContainerIds: [CHILD_CONTAINER_ID],
    expiresAt: "2026-12-28T13:15:00.000Z",
    missingContainerIds: [CHILD_CONTAINER_ID],
    organizationId: ORGANIZATION_ID,
    stageId: STAGE_ID,
    stagedContainerIds: [],
    staleContainerIds: [],
    targetContainerId: TARGET_CONTAINER_ID,
    targetKind: "container_rotation",
    targetPrincipalId: null,
    ...overrides,
  };
}

testApiClient(
  "carried-rekey stage lifecycle methods send and validate 201, 200, and 204 responses",
  async () => {
    const calls: CapturedHttpCall[] = [];
    server.use(
      http.post(
        `${apiBaseUrl}/containers/carried-rekey-stages`,
        async ({ request }) => {
          calls.push(await captureHttpCall(request));
          return HttpResponse.json(stageStatus(), { status: 201 });
        },
      ),
      http.put(
        `${apiBaseUrl}/containers/carried-rekey-stages/${STAGE_ID}/chunks`,
        async ({ request }) => {
          calls.push(await captureHttpCall(request));
          return HttpResponse.json(
            stageStatus({
              missingContainerIds: [],
              stagedContainerIds: [CHILD_CONTAINER_ID],
            }),
          );
        },
      ),
      http.get(
        `${apiBaseUrl}/containers/carried-rekey-stages/${STAGE_ID}`,
        async ({ request }) => {
          calls.push(await captureHttpCall(request));
          return HttpResponse.json(
            stageStatus({
              missingContainerIds: [],
              stagedContainerIds: [CHILD_CONTAINER_ID],
              staleContainerIds: [CHILD_CONTAINER_ID],
            }),
          );
        },
      ),
      http.delete(
        `${apiBaseUrl}/containers/carried-rekey-stages/${STAGE_ID}`,
        async ({ request }) => {
          calls.push(await captureHttpCall(request));
          return new HttpResponse(null, { status: 204 });
        },
      ),
    );

    const client = new ApiClient(apiBaseUrl);
    const created = await client.createCarriedRekeyStageResult({
      expectedContainerIds: [CHILD_CONTAINER_ID],
      organizationId: ORGANIZATION_ID,
      targetContainerId: TARGET_CONTAINER_ID,
      targetKind: "container_rotation",
    });
    expect(created.ok && created.data.stageId).toBe(STAGE_ID);

    const uploaded = await client.uploadCarriedRekeyStageChunkResult(STAGE_ID, {
      entries: [
        {
          containerId: CHILD_CONTAINER_ID,
          request: createContainerMutationRequest(),
        },
      ],
    });
    expect(uploaded.ok && uploaded.data.stagedContainerIds).toEqual([
      CHILD_CONTAINER_ID,
    ]);

    const status = await client.getCarriedRekeyStageResult(STAGE_ID);
    expect(status.ok && status.data.staleContainerIds).toEqual([
      CHILD_CONTAINER_ID,
    ]);

    const abandoned = await client.abandonCarriedRekeyStageResult(STAGE_ID);
    expect(abandoned).toEqual({ data: undefined, ok: true });
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `POST ${apiBaseUrl}/containers/carried-rekey-stages`,
      `PUT ${apiBaseUrl}/containers/carried-rekey-stages/${STAGE_ID}/chunks`,
      `GET ${apiBaseUrl}/containers/carried-rekey-stages/${STAGE_ID}`,
      `DELETE ${apiBaseUrl}/containers/carried-rekey-stages/${STAGE_ID}`,
    ]);
  },
);

testApiClient(
  "rotations forward carriedRekeyStageId and surface stage conflict hints",
  async () => {
    const calls: CapturedHttpCall[] = [];
    const carried = createContainerMutationResponse();
    server.use(
      http.post(
        `${apiBaseUrl}/containers/${TARGET_CONTAINER_ID}/rekey`,
        async ({ request }) => {
          calls.push(await captureHttpCall(request));
          if (calls.length === 1) {
            return HttpResponse.json(
              {
                code: "carried_rekey_stage_stale",
                error: "Carried rekey stage contains stale descendant rekeys",
                staleContainerIds: [CHILD_CONTAINER_ID],
              },
              { status: 409 },
            );
          }
          return HttpResponse.json({
            ...createContainerMutationResponse(),
            containerRekeys: [carried],
          });
        },
      ),
    );
    const client = new ApiClient(apiBaseUrl);
    const request = {
      ...createContainerMutationRequest(),
      carriedRekeyStageId: STAGE_ID,
    };
    const conflict = await client.rekeyContainerResult(
      TARGET_CONTAINER_ID,
      request,
      { reportErrors: false },
    );
    expect(conflict).toMatchObject({
      code: "carried_rekey_stage_stale",
      ok: false,
      staleContainerIds: [CHILD_CONTAINER_ID],
      status: 409,
    });
    const committed = await client.rekeyContainerResult(
      TARGET_CONTAINER_ID,
      request,
    );
    expect(committed.ok && committed.data.containerRekeys).toEqual([carried]);
    expect(JSON.parse(calls[0]?.body ?? "{}").carriedRekeyStageId).toBe(
      STAGE_ID,
    );
  },
);
