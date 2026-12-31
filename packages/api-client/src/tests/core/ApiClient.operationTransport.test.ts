import { expect } from "bun:test";
import { BILLING_ERROR_CODES } from "@tearleads/validators/billing";
import { DOCUMENT_NOT_FOUND_ERROR_CODE } from "@tearleads/validators/response";
import { HttpResponse, http } from "msw";
import {
  createContainerCreateWithMetadataDocumentRequest,
  createDocumentSyncRequest,
} from "../../../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  type CapturedHttpCall,
  recordedRoute,
  server,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import {
  billingInactivePaymentRequiredResponse,
  createPaymentRequiredTrackingClient,
  paymentRequiredResponse,
} from "../../../test/helpers/paymentRequiredTestHelpers";
import {
  createOrganizationRequestFixture,
  createRegistrationRequestFixture,
  registerUserWithFixture,
} from "../../../test/helpers/provisioningFixtures";
import { ApiClient } from "../../ApiClient";

function stubPaymentRequiredContainerCreate(
  error = "Organization cannot sync",
) {
  server.use(
    http.post(`${apiBaseUrl}/containers/with-metadata-document`, () =>
      billingInactivePaymentRequiredResponse("organization-1", error),
    ),
  );
  return createPaymentRequiredTrackingClient();
}

testApiClient(
  "auth challenge transport sends schema-derived JSON without a bearer",
  async () => {
    const calls: CapturedHttpCall[] = [];
    const fingerprint = "b".repeat(64);
    const challenge = "a".repeat(64);
    server.use(
      recordedRoute("post", "/auth/challenge", calls, () =>
        HttpResponse.json({ challenge }),
      ),
    );
    expect(
      await new ApiClient(apiBaseUrl).requestAuthChallengeResult(fingerprint),
    ).toEqual({ ok: true, data: { challenge } });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      authorization: null,
      contentType: "application/json",
      method: "POST",
      url: `${apiBaseUrl}/auth/challenge`,
    });
    expect(JSON.parse(calls[0]?.body ?? "null")).toEqual({ fingerprint });
  },
);

testApiClient(
  "provisioning transport preserves payloads, headers, and HTTP failures",
  async () => {
    const calls: CapturedHttpCall[] = [];
    server.use(
      recordedRoute("post", "/auth/register", calls, () =>
        HttpResponse.json(
          { error: "registration conflict" },
          { status: 409, statusText: "Conflict" },
        ),
      ),
      recordedRoute("post", "/organizations", calls, () =>
        HttpResponse.json(
          { error: "organization conflict" },
          { status: 409, statusText: "Conflict" },
        ),
      ),
    );
    const registration = createRegistrationRequestFixture();
    const registrationClient = new ApiClient(apiBaseUrl);
    const errors: string[] = [];
    registrationClient.setOnError((message) => errors.push(message));

    await expect(
      registerUserWithFixture(registrationClient, registration),
    ).resolves.toBeNull();

    const organization = createOrganizationRequestFixture();
    const organizationClient = new ApiClient(apiBaseUrl);
    organizationClient.setAuthToken("session-token");
    organizationClient.setOnError((message) => errors.push(message));
    await expect(
      organizationClient.createOrganization(organization),
    ).resolves.toBeNull();

    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      authorization: null,
      contentType: "application/json",
      method: "POST",
      url: `${apiBaseUrl}/auth/register`,
    });
    expect(JSON.parse(calls[0]?.body ?? "null")).toEqual(registration);
    expect(calls[1]).toMatchObject({
      authorization: "Bearer session-token",
      contentType: "application/json",
      method: "POST",
      url: `${apiBaseUrl}/organizations`,
    });
    expect(JSON.parse(calls[1]?.body ?? "null")).toEqual(organization);
    expect(errors).toEqual([
      "POST /auth/register: 409 Conflict: registration conflict",
      "POST /organizations: 409 Conflict: organization conflict",
    ]);
  },
);

testApiClient("rejects failures at undeclared operation statuses", async () => {
  server.use(
    http.get(`${apiBaseUrl}/`, () =>
      HttpResponse.json(
        {
          code: "session_refresh_required",
          error: "Untrusted session failure",
        },
        { status: 401 },
      ),
    ),
  );

  let refreshCount = 0;
  const errors: string[] = [];
  const client = new ApiClient(apiBaseUrl);
  client.setAuthToken("session-token");
  client.setOnError((message) => errors.push(message));
  client.setOnSessionExpired(() => {
    refreshCount += 1;
    return true;
  });

  await expect(client.getHealth()).resolves.toBeNull();

  expect(refreshCount).toBe(0);
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain("Invalid failure response body");
  expect(errors[0]?.includes("Untrusted session failure")).toBe(false);
});

testApiClient("accepts the global database-unavailable failure", async () => {
  server.use(
    http.get(`${apiBaseUrl}/auth/user-identity/:userId`, () =>
      HttpResponse.json(
        {
          code: "session_refresh_required",
          error: "Database temporarily unavailable",
        },
        { status: 503, statusText: "Service Unavailable" },
      ),
    ),
  );
  const errors: string[] = [];
  const client = new ApiClient(apiBaseUrl);
  client.setOnError((message) => errors.push(message));

  await expect(client.getUserIdentity("user-1")).resolves.toBeNull();

  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain("Database temporarily unavailable");
  expect(errors[0]?.includes("Invalid failure response body")).toBe(false);
  expect(
    client.getRequestFailure({
      method: "GET",
      path: "/auth/user-identity/user-1",
    }),
  ).not.toHaveProperty("code");
});

testApiClient("rejects malformed coded writer-projection absence", async () => {
  let errorText = "";
  server.use(
    http.post(`${apiBaseUrl}/documents/writer-projections/query`, () =>
      HttpResponse.json({
        bundles: {},
        omittedBundles: [],
        policyEvidenceByOrganization: {},
        results: [
          {
            documentId: "document-1",
            failure: {
              code: DOCUMENT_NOT_FOUND_ERROR_CODE,
              error: errorText,
              status: 404,
            },
          },
        ],
      }),
    ),
  );
  const client = new ApiClient(apiBaseUrl);

  const malformed = await client.getDocumentWriterProjectionResult(
    "document-1",
    { reportErrors: false },
  );
  expect(malformed).toMatchObject({ kind: "shape", ok: false, status: 200 });
  expect(malformed.ok ? undefined : malformed.code).toBeUndefined();

  errorText = "Document not found";
  const valid = await client.getDocumentWriterProjectionResult("document-1", {
    reportErrors: false,
  });
  expect(valid).toMatchObject({
    code: DOCUMENT_NOT_FOUND_ERROR_CODE,
    kind: "http",
    ok: false,
    status: 404,
  });
});

testApiClient(
  "preserves validated Stripe checkout option codes without diagnostics",
  async () => {
    server.use(
      http.get(
        `${apiBaseUrl}/organizations/:organizationId/billing/stripe/options`,
        () =>
          HttpResponse.json(
            {
              code: BILLING_ERROR_CODES.rosterOverCapacity,
              error: "",
            },
            { status: 409, statusText: "Conflict" },
          ),
      ),
    );
    const client = new ApiClient(apiBaseUrl);

    const result = await client.getStripeCheckoutOptions("organization-1", {
      reportErrors: false,
    });

    expect(result).toMatchObject({
      code: BILLING_ERROR_CODES.rosterOverCapacity,
      ok: false,
      status: 409,
    });
  },
);

testApiClient(
  "legacy requests notify from validated operation failures",
  async () => {
    const { blockedOrganizations, client } =
      stubPaymentRequiredContainerCreate();

    await expect(
      client.createContainerWithMetadataDocumentResult(
        createContainerCreateWithMetadataDocumentRequest(),
        {
          expectedPaymentRequiredOrganizationId: "organization-1",
          reportErrors: false,
        },
      ),
    ).resolves.toMatchObject({ ok: false, status: 402 });

    expect(blockedOrganizations).toEqual(["organization-1"]);
  },
);

testApiClient(
  "notifies from a validated payment target when its error is blank",
  async () => {
    const { blockedOrganizations, client } =
      stubPaymentRequiredContainerCreate("   ");

    const result = await client.createContainerWithMetadataDocumentResult(
      createContainerCreateWithMetadataDocumentRequest(),
      {
        expectedPaymentRequiredOrganizationId: "organization-1",
        reportErrors: false,
      },
    );

    expect(result).toMatchObject({ ok: false, status: 402 });
    expect(result.ok ? "" : result.message).not.toContain(
      "Invalid failure response body",
    );
    expect(blockedOrganizations).toEqual(["organization-1"]);
  },
);

testApiClient(
  "validates payment failures without an organization callback binding",
  async () => {
    const { blockedOrganizations, client } =
      stubPaymentRequiredContainerCreate();

    const result = await client.createContainerWithMetadataDocumentResult(
      createContainerCreateWithMetadataDocumentRequest(),
      { reportErrors: false },
    );

    expect(result).toMatchObject({ ok: false, status: 402 });
    expect(result.ok ? "" : result.message).toContain(
      "Organization cannot sync",
    );
    expect(result.ok ? "" : result.message).not.toContain(
      "Invalid failure response body",
    );
    expect(blockedOrganizations).toEqual([]);
  },
);

testApiClient(
  "ignores malformed declared payment-required failures",
  async () => {
    server.use(
      http.post(`${apiBaseUrl}/documents/:documentId/sync`, () =>
        paymentRequiredResponse({
          error: "Untrusted payment failure",
          organizationId: "organization-1",
        }),
      ),
    );
    const { blockedOrganizations, client } =
      createPaymentRequiredTrackingClient();

    const result = await client.syncDocumentResult(
      "document-1",
      createDocumentSyncRequest(),
      {
        expectedPaymentRequiredOrganizationId: "organization-1",
        reportErrors: false,
      },
    );

    expect(result).toMatchObject({ ok: false, status: 402 });
    expect(result.ok ? "" : result.message).toContain(
      "Invalid failure response body",
    );
    expect(blockedOrganizations).toEqual([]);
  },
);

testApiClient(
  "ignores payment-shaped failures at undeclared statuses",
  async () => {
    server.use(
      http.get(`${apiBaseUrl}/auth/user-identity/:userId`, () =>
        billingInactivePaymentRequiredResponse(
          "organization-1",
          "Untrusted payment failure",
        ),
      ),
    );
    const { blockedOrganizations, client } =
      createPaymentRequiredTrackingClient();

    await expect(client.getUserIdentity("user-1")).resolves.toBeNull();

    expect(blockedOrganizations).toEqual([]);
  },
);
