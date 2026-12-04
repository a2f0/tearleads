import { expect, test } from "bun:test";
import {
  commitOrganizationGroupPolicyOperation,
  createContainerWithMetadataDocumentOperation,
  documentSyncOperation,
  linkDocumentOperation,
  moveContainerOperation,
  rekeyContainerOperation,
  shareContainerOperation,
  webSocketTicketOperation,
} from "@tearleads/validators/operation";
import {
  CONTAINER_CARRIED_REKEY_LIMIT_REACHED_ERROR_CODE,
  SESSION_ERROR_CODES,
} from "@tearleads/validators/response";
import { MAX_ROTATION_CONTAINER_REKEYS } from "@tearleads/validators/util";
import {
  describeErrorResponse,
  isRefreshableSessionError,
  normalizeApiBaseUrl,
} from "./requestInternals";

test("API base URL normalization preserves internal paths and strips trailing slashes", () => {
  const cases: ReadonlyArray<readonly [string | null | undefined, string]> = [
    [null, ""],
    [undefined, ""],
    [" \n\t ", ""],
    ["/", ""],
    ["////", ""],
    [" /api/// ", "/api"],
    ["https://example.test/a//b/", "https://example.test/a//b"],
    ["https://example.test/🦭/", "https://example.test/🦭"],
  ];
  for (const [input, expected] of cases) {
    expect(normalizeApiBaseUrl(input)).toBe(expected);
  }
});

test("API base URLs preserve long internal slash runs", () => {
  const baseUrl = `https://example.test/${"/".repeat(100_000)}x`;
  expect(normalizeApiBaseUrl(baseUrl)).toBe(baseUrl);
  expect(normalizeApiBaseUrl(`${baseUrl}///`)).toBe(baseUrl);
}, 1_000);

test("session refresh requires the exact status and stable code", () => {
  expect(
    isRefreshableSessionError(401, SESSION_ERROR_CODES.refreshRequired),
  ).toBe(true);
  expect(isRefreshableSessionError(401, null)).toBe(false);
  expect(isRefreshableSessionError(401, "unknown_code")).toBe(false);
  expect(
    isRefreshableSessionError(401, ` ${SESSION_ERROR_CODES.refreshRequired} `),
  ).toBe(false);
  expect(
    isRefreshableSessionError(403, SESSION_ERROR_CODES.refreshRequired),
  ).toBe(false);
});

test("describeErrorResponse preserves schema-validated codes exactly", async () => {
  const response = Response.json(
    {
      code: "document_sync_state_stale",
      error: "Stale state",
    },
    { status: 409 },
  );

  expect(
    await describeErrorResponse(response, documentSyncOperation),
  ).toMatchObject({
    code: "document_sync_state_stale",
    error: "Stale state",
  });
});

test("describeErrorResponse rejects malformed declared failure bodies", async () => {
  const responses = [
    new Response("not-json", { status: 401 }),
    Response.json({ code: "unknown_code", error: "Expired" }, { status: 401 }),
  ];

  for (const response of responses) {
    expect(
      await describeErrorResponse(response, webSocketTicketOperation),
    ).toEqual({
      code: null,
      detail: ": Invalid failure response body",
      error: null,
    });
  }
});

test("describeErrorResponse preserves undeclared raw HTTP failures", async () => {
  expect(await describeErrorResponse(new Response("gateway offline"))).toEqual({
    code: null,
    detail: ": gateway offline",
    error: null,
  });
});

test("describeErrorResponse ignores codes retained by generic schemas", async () => {
  const response = Response.json(
    {
      code: SESSION_ERROR_CODES.refreshRequired,
      error: "Generic failure",
    },
    { status: 500 },
  );

  expect(
    await describeErrorResponse(
      response,
      createContainerWithMetadataDocumentOperation,
    ),
  ).toEqual({
    code: null,
    detail: ": Generic failure",
    error: "Generic failure",
  });
});

test("describeErrorResponse cancels bodies at undeclared statuses", async () => {
  let cancelled = false;
  const response = new Response(
    new ReadableStream({
      cancel: () => {
        cancelled = true;
      },
    }),
    { status: 418 },
  );

  await describeErrorResponse(response, webSocketTicketOperation);

  expect(cancelled).toBe(true);
});

test("undeclared statuses do not wait for a cloned response body", async () => {
  const response = new Response(new ReadableStream(), { status: 418 });
  const clone = response.clone();
  try {
    expect(
      await describeErrorResponse(response, webSocketTicketOperation),
    ).toEqual({
      code: null,
      detail: ": Invalid failure response body",
      error: null,
    });
  } finally {
    await clone.body?.cancel();
  }
});

test("describeErrorResponse preserves sync stale-policy repair heads", async () => {
  const response = Response.json(
    {
      code: "document_sync_state_stale",
      error: "Principal policy is stale",
      principalHeads: [],
    },
    { status: 409 },
  );

  expect(
    await describeErrorResponse(response, documentSyncOperation),
  ).toMatchObject({
    code: "document_sync_state_stale",
    stalePrincipalHeads: [],
  });
});

for (const code of [
  "document_sync_peer_owned",
  "document_sync_dependency_uncommitted",
]) {
  test(`describeErrorResponse preserves ${code} frontiers`, async () => {
    const peerFrontiers = [{ committedEndCounter: 5, peerId: "900" }];
    const response = Response.json(
      { code, error: "Document peer refused", peerFrontiers },
      { status: 409 },
    );

    expect(
      await describeErrorResponse(response, documentSyncOperation),
    ).toMatchObject({ code, peerFrontiers });
  });
}

test("describeErrorResponse ignores peer frontiers on other sync conflicts", async () => {
  const response = Response.json(
    {
      code: "document_sync_conflict",
      error: "Terminal conflict",
      peerFrontiers: [{ committedEndCounter: 5, peerId: "900" }],
    },
    { status: 409 },
  );

  expect(
    await describeErrorResponse(response, documentSyncOperation),
  ).not.toHaveProperty("peerFrontiers");
});

test("describeErrorResponse ignores policy bundles on terminal sync conflicts", async () => {
  const response = Response.json(
    {
      code: "document_sync_conflict",
      error: "Terminal conflict",
      principalHeads: [],
    },
    { status: 409 },
  );

  expect(
    await describeErrorResponse(response, documentSyncOperation),
  ).not.toHaveProperty("stalePrincipalHeads");
});

test("describeErrorResponse ignores stale-policy bundles at generic statuses", async () => {
  const response = Response.json(
    {
      code: "principal_policy_stale",
      error: "Injected repair metadata",
      principalHeads: [],
    },
    { status: 400 },
  );

  expect(
    await describeErrorResponse(
      response,
      createContainerWithMetadataDocumentOperation,
    ),
  ).not.toHaveProperty("stalePrincipalHeads");
});

test("describeErrorResponse preserves validated payment targets", async () => {
  const response = Response.json(
    {
      error: "Sync seat required",
      organizationId: "organization-1",
      reason: "sync_seat_unassigned",
    },
    { status: 402 },
  );

  expect(
    await describeErrorResponse(
      response,
      documentSyncOperation,
      "organization-1",
    ),
  ).toMatchObject({
    error: "Sync seat required",
    paymentRequiredOrganizationId: "organization-1",
  });
});

// A rotation refused for stranding a level above a directly granted container
// is answerable: the caller signs the named descendant rekeys and resubmits.

test.each([
  "container_descendant_rekeys_required",
  "container_descendant_rekeys_inaccessible",
])("describeErrorResponse preserves descendant ids for %s", async (code) => {
  const response = Response.json(
    {
      code,
      error: "Container rotation must carry its descendant rekeys",
      requiredContainerIds: ["upper", "lower"],
    },
    { status: 409 },
  );
  expect(
    await describeErrorResponse(response, rekeyContainerOperation),
  ).toMatchObject({
    code,
    requiredContainerIds: ["upper", "lower"],
  });
});

test("describeErrorResponse ignores container ids under any other code", async () => {
  const response = Response.json(
    {
      code: "container_mutation_state_stale",
      error: "Container manifest head is stale",
      requiredContainerIds: ["injected"],
    },
    { status: 409 },
  );
  expect(
    await describeErrorResponse(response, rekeyContainerOperation),
  ).not.toHaveProperty("requiredContainerIds");
});

test("describeErrorResponse rejects a malformed container id list", async () => {
  const response = Response.json(
    {
      code: "container_descendant_rekeys_required",
      error: "Container rotation must carry its descendant rekeys",
      requiredContainerIds: ["upper", 7, ""],
    },
    { status: 409 },
  );
  expect(
    await describeErrorResponse(response, rekeyContainerOperation),
  ).not.toHaveProperty("requiredContainerIds");
});

test("describeErrorResponse accepts up to MAX_ROTATION_CONTAINER_REKEYS (256) descendant ids and rejects overflow", async () => {
  const atCap = Array.from(
    { length: MAX_ROTATION_CONTAINER_REKEYS },
    (_, index) => `container-${index}`,
  );
  const accepted = await describeErrorResponse(
    Response.json(
      {
        code: "container_descendant_rekeys_required",
        error: "Container rotation must carry its descendant rekeys",
        requiredContainerIds: atCap,
      },
      { status: 409 },
    ),
    rekeyContainerOperation,
  );
  expect(accepted.code).toBe("container_descendant_rekeys_required");
  expect(accepted.requiredContainerIds).toEqual(atCap);

  const rejected = await describeErrorResponse(
    Response.json(
      {
        code: "container_descendant_rekeys_required",
        error: "Container rotation must carry its descendant rekeys",
        requiredContainerIds: [...atCap, "overflow"],
      },
      { status: 409 },
    ),
    rekeyContainerOperation,
  );
  expect(rejected.code).toBeNull();
  expect(rejected).not.toHaveProperty("requiredContainerIds");
});

test.each([
  ["share", shareContainerOperation],
  ["move", moveContainerOperation],
  ["link", linkDocumentOperation],
  ["group policy commit", commitOrganizationGroupPolicyOperation],
] as const)(
  "describeErrorResponse preserves container_carried_rekey_limit_reached on %s 409",
  async (_label, operation) => {
    const response = Response.json(
      {
        code: CONTAINER_CARRIED_REKEY_LIMIT_REACHED_ERROR_CODE,
        error: "Organization carried descendant rekey limit reached",
      },
      { status: 409 },
    );
    expect(await describeErrorResponse(response, operation)).toMatchObject({
      code: CONTAINER_CARRIED_REKEY_LIMIT_REACHED_ERROR_CODE,
      error: "Organization carried descendant rekey limit reached",
    });
  },
);
