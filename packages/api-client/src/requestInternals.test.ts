import { expect, test } from "bun:test";
import {
  commitOrganizationGroupPolicyOperation,
  createContainerWithMetadataDocumentOperation,
  documentSyncOperation,
  type HttpOperation,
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
import { MAX_STAGED_CARRIED_REKEYS } from "@tearleads/validators/util";
import {
  describeErrorResponse,
  isRefreshableSessionError,
  normalizeApiBaseUrl,
} from "./requestInternals";

function describeJsonError(
  body: Record<string, unknown>,
  status: number,
  operation: HttpOperation,
  expectedPaymentRequiredOrganizationId?: string,
) {
  return describeErrorResponse(
    Response.json(body, { status }),
    operation,
    expectedPaymentRequiredOrganizationId,
  );
}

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
  const described = await describeJsonError(
    {
      code: "document_sync_state_stale",
      error: "Principal policy is stale",
      principalHeads: [],
    },
    409,
    documentSyncOperation,
  );
  expect(described).toMatchObject({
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
    expect(
      await describeJsonError(
        { code, error: "Document peer refused", peerFrontiers },
        409,
        documentSyncOperation,
      ),
    ).toMatchObject({ code, peerFrontiers });
  });
}

test.each([
  [
    "ignores peer frontiers on other sync conflicts",
    {
      code: "document_sync_conflict",
      error: "Terminal conflict",
      peerFrontiers: [{ committedEndCounter: 5, peerId: "900" }],
    },
    409,
    documentSyncOperation,
    "peerFrontiers",
  ],
  [
    "ignores policy bundles on terminal sync conflicts",
    {
      code: "document_sync_conflict",
      error: "Terminal conflict",
      principalHeads: [],
    },
    409,
    documentSyncOperation,
    "stalePrincipalHeads",
  ],
  [
    "ignores stale-policy bundles at generic statuses",
    {
      code: "principal_policy_stale",
      error: "Injected repair metadata",
      principalHeads: [],
    },
    400,
    createContainerWithMetadataDocumentOperation,
    "stalePrincipalHeads",
  ],
  [
    "ignores container ids under any other code",
    {
      code: "container_mutation_state_stale",
      error: "Container manifest head is stale",
      requiredContainerIds: ["injected"],
    },
    409,
    rekeyContainerOperation,
    "requiredContainerIds",
  ],
  [
    "rejects a malformed container id list",
    {
      code: "container_descendant_rekeys_required",
      error: "Container rotation must carry its descendant rekeys",
      requiredContainerIds: ["upper", 7, ""],
    },
    409,
    rekeyContainerOperation,
    "requiredContainerIds",
  ],
] as const)(
  "describeErrorResponse %s",
  async (_label, body, status, operation, omittedProperty) => {
    expect(await describeJsonError(body, status, operation)).not.toHaveProperty(
      omittedProperty,
    );
  },
);

test("describeErrorResponse preserves validated payment targets", async () => {
  const described = await describeJsonError(
    {
      error: "Sync seat required",
      organizationId: "organization-1",
      reason: "sync_seat_unassigned",
    },
    402,
    documentSyncOperation,
    "organization-1",
  );
  expect(described).toMatchObject({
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
  expect(
    await describeJsonError(
      {
        code,
        error: "Container rotation must carry its descendant rekeys",
        requiredContainerIds: ["upper", "lower"],
      },
      409,
      rekeyContainerOperation,
    ),
  ).toMatchObject({
    code,
    requiredContainerIds: ["upper", "lower"],
  });
});

test("describeErrorResponse accepts up to MAX_STAGED_CARRIED_REKEYS (1024) descendant ids on rotations and rejects overflow", async () => {
  const atCap = Array.from(
    { length: MAX_STAGED_CARRIED_REKEYS },
    (_, index) => `container-${index}`,
  );
  const accepted = await describeJsonError(
    {
      code: "container_descendant_rekeys_required",
      error: "Container rotation must carry its descendant rekeys",
      requiredContainerIds: atCap,
    },
    409,
    rekeyContainerOperation,
  );
  expect(accepted.code).toBe("container_descendant_rekeys_required");
  expect(accepted.requiredContainerIds).toEqual(atCap);

  const rejected = await describeJsonError(
    {
      code: "container_descendant_rekeys_required",
      error: "Container rotation must carry its descendant rekeys",
      requiredContainerIds: [...atCap, "overflow"],
    },
    409,
    rekeyContainerOperation,
  );
  expect(rejected.code).toBeNull();
  expect(rejected).not.toHaveProperty("requiredContainerIds");
});

test("describeErrorResponse preserves carried-rekey stage missing and stale container hints", async () => {
  const missingId = "11111111-1111-4111-8111-111111111111";
  const staleId = "22222222-2222-4222-8222-222222222222";
  expect(
    await describeJsonError(
      {
        code: "carried_rekey_stage_incomplete",
        error: "Stage incomplete",
        missingContainerIds: [missingId],
      },
      409,
      rekeyContainerOperation,
    ),
  ).toMatchObject({
    code: "carried_rekey_stage_incomplete",
    missingContainerIds: [missingId],
  });
  expect(
    await describeJsonError(
      {
        code: "carried_rekey_stage_stale",
        error: "Stage stale",
        staleContainerIds: [staleId],
      },
      409,
      commitOrganizationGroupPolicyOperation,
    ),
  ).toMatchObject({
    code: "carried_rekey_stage_stale",
    staleContainerIds: [staleId],
  });
});

test.each([
  ["share", shareContainerOperation],
  ["move", moveContainerOperation],
  ["link", linkDocumentOperation],
  ["group policy commit", commitOrganizationGroupPolicyOperation],
] as const)(
  "describeErrorResponse preserves container_carried_rekey_limit_reached on %s 409",
  async (_label, operation) => {
    expect(
      await describeJsonError(
        {
          code: CONTAINER_CARRIED_REKEY_LIMIT_REACHED_ERROR_CODE,
          error: "Organization carried descendant rekey limit reached",
        },
        409,
        operation,
      ),
    ).toMatchObject({
      code: CONTAINER_CARRIED_REKEY_LIMIT_REACHED_ERROR_CODE,
      error: "Organization carried descendant rekey limit reached",
    });
  },
);
