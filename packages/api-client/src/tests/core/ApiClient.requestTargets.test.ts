import { expect, spyOn, test } from "bun:test";
import { ApiClient } from "../../ApiClient";

const ORGANIZATION = "11111111-1111-4111-8111-111111111111";
const GROUP = "22222222-2222-4222-8222-222222222222";
const USER = "33333333-3333-4333-8333-333333333333";
const SESSION = "a".repeat(64);
const HASH = "b".repeat(64);
const organization = `/organizations/${ORGANIZATION}`;
const group = `${organization}/groups/${GROUP}`;
const billing = `${organization}/billing`;
const membership = `/organization-memberships/${ORGANIZATION}`;

/** The client sends a body on as it is, so any JSON object stands in for one. */
const sent = JSON.parse('{"sent":true}');

type Call = (api: ApiClient) => Promise<unknown>;

const WITHOUT_BODY: readonly (readonly [string, Call])[] = [
  ["GET /auth/sessions", (api) => api.listSessions()],
  [`DELETE /auth/sessions/${SESSION}`, (api) => api.destroySession(SESSION)],
  ["POST /auth/logout", (api) => api.logout()],
  ["GET /auth/user-identity/user%2F1", (api) => api.getUserIdentity("user/1")],
  [
    `GET ${organization}/data-usage`,
    (api) => api.getOrganizationDataUsageResult(ORGANIZATION),
  ],
  ["GET /organization-memberships", (api) => api.listOrganizationMemberships()],
  [
    `DELETE ${membership}/leave-request`,
    (api) => api.setOrganizationLeaveRequest(ORGANIZATION, null),
  ],
  [
    `GET /principals/group/${GROUP}/policy/member-envelopes?stateHash=${HASH}`,
    (api) => api.getPrincipalMemberEnvelopesResult("group", GROUP, HASH),
  ],
  [`GET ${billing}`, (api) => api.getOrganizationBilling(ORGANIZATION)],
  [
    "GET /organizations/organization%2F1/billing",
    (api) => api.getOrganizationBilling("organization/1"),
  ],
  [
    `GET ${billing}/history`,
    (api) => api.getOrganizationBillingHistory(ORGANIZATION),
  ],
  [
    `GET ${billing}/management-url`,
    (api) => api.getOrganizationBillingManagementUrl(ORGANIZATION),
  ],
  [
    `GET ${billing}/native/eligibility?store=play_store`,
    (api) =>
      api.getOrganizationNativePurchaseEligibility(ORGANIZATION, "play_store"),
  ],
  [
    `POST ${billing}/native/play_store/claim`,
    (api) =>
      api.claimNativeOrganizationSubscription(ORGANIZATION, "play_store"),
  ],
  [`POST ${billing}/trial`, (api) => api.startOrganizationTrial(ORGANIZATION)],
  [
    `GET ${billing}/stripe/options`,
    (api) => api.getStripeCheckoutOptions(ORGANIZATION),
  ],
  [
    `POST ${billing}/stripe/cancel`,
    (api) => api.cancelStripeSubscription(ORGANIZATION),
  ],
  [
    "GET /containers/container%2F1/kek-log?keyringForEpoch=2&afterKeyEpoch=1",
    (api) =>
      api.getContainerKekLog("container/1", {
        afterKeyEpoch: 1,
        keyringForEpoch: 2,
      }),
  ],
  [
    "GET /documents/document%2F1/dek-log?afterKeyEpoch=1&keyringForEpoch=2",
    (api) =>
      api.getDocumentDekLog("document/1", {
        afterKeyEpoch: 1,
        keyringForEpoch: 2,
      }),
  ],
  [
    "GET /documents/document%2F1/purge?documentCheckpointManifestHash=head",
    (api) =>
      api.getDocumentPurgeProof("document/1", {
        documentCheckpointManifestHash: "head",
      }),
  ],
  [
    "GET /documents/document%2F1/purge",
    (api) => api.getDocumentPurgeProof("document/1"),
  ],
  [
    `GET /blobs/stages/multipart/${GROUP}`,
    (api) => api.getMultipartBlobStage(GROUP),
  ],
  [
    "GET /documents/document%2F1/attachments",
    (api) => api.listDocumentAttachments("document/1"),
  ],
  [
    "GET /documents/document%2F1/attachments/recoverable?slotId=slot&limit=5",
    (api) =>
      api.listRecoverableDocumentAttachments("document/1", {
        limit: 5,
        slotId: "slot",
      }),
  ],
];

const WITH_BODY: readonly (readonly [string, Call, unknown?])[] = [
  [
    `PUT ${organization}/roster/${USER}`,
    (api) => api.updateOrganizationRosterEntry(ORGANIZATION, USER, sent),
  ],
  [
    `PUT ${membership}`,
    (api) => api.updateOrganizationMembership(ORGANIZATION, sent),
  ],
  [
    `PUT ${membership}/leave-request`,
    (api) => api.setOrganizationLeaveRequest(ORGANIZATION, sent),
  ],
  [
    `PUT ${organization}/profile`,
    (api) => api.updateOrganizationProfile(ORGANIZATION, sent),
  ],
  [
    `POST ${organization}/groups?readModelCursor=cursor`,
    (api) =>
      api.createOrganizationGroup(ORGANIZATION, sent, {
        readModelCursor: "cursor",
      }),
  ],
  [
    `DELETE ${group}`,
    (api) => api.deleteOrganizationGroup(ORGANIZATION, GROUP, sent),
  ],
  [
    `PUT ${group}/policy-commit?readModelCursor=cursor`,
    (api) =>
      api.commitOrganizationGroupPolicyResult(ORGANIZATION, GROUP, sent, {
        readModelCursor: "cursor",
      }),
  ],
  [
    `POST ${billing}/stripe/checkout`,
    (api) => api.createStripeCheckout(ORGANIZATION, "price_1"),
    { priceId: "price_1" },
  ],
  [
    `POST ${billing}/stripe/checkout-session`,
    (api) =>
      api.createStripeCheckoutSession(ORGANIZATION, "price_1", "https://back"),
    { priceId: "price_1", returnUrl: "https://back" },
  ],
  [
    `POST ${billing}/stripe/plan`,
    (api) => api.changeStripePlan(ORGANIZATION, "price_1", 3),
    { currentSeatCount: 3, priceId: "price_1" },
  ],
  [
    "POST /containers/with-metadata-document",
    (api) => api.createContainerWithMetadataDocument(sent),
  ],
  [
    "POST /containers/with-metadata-document",
    (api) => api.createContainerWithMetadataDocumentResult(sent),
  ],
  [
    "POST /containers/container%2F1/share?readModelCursor=cursor",
    (api) =>
      api.shareContainer("container/1", sent, { readModelCursor: "cursor" }),
  ],
  [
    "POST /containers/container%2F1/share",
    (api) => api.shareContainer("container/1", sent),
  ],
  [
    "POST /containers/container%2F1/revoke",
    (api) => api.revokeContainer("container/1", sent),
  ],
  [
    "POST /containers/container%2F1/rekey",
    (api) => api.rekeyContainer("container/1", sent),
  ],
  [
    "POST /containers/container%2F1/move",
    (api) => api.moveContainer("container/1", sent),
  ],
  [
    "POST /containers/container%2F1/recite",
    (api) => api.reciteContainer("container/1", sent),
  ],
  ["POST /documents", (api) => api.createDocument(sent)],
  ["POST /documents", (api) => api.createDocumentResult(sent)],
  [
    "POST /documents/document%2F1/link",
    (api) => api.linkDocument("document/1", sent),
  ],
  [
    "POST /documents/document%2F1/unlink",
    (api) => api.unlinkDocumentResult("document/1", sent),
  ],
  [
    "POST /documents/document%2F1/purge",
    (api) => api.purgeDocument("document/1", sent),
  ],
  [
    "POST /blobs/stages/multipart",
    (api) => api.initiateMultipartBlobStage(sent),
  ],
  [
    "POST /blobs/blob%2F1/attachment-bindings",
    (api) => api.bindBlobAttachment("blob/1", sent),
  ],
  [
    "POST /blobs/blob%2F1/attachment-bindings/binding%2F1/detach",
    (api) => api.detachBlobAttachment("blob/1", "binding/1", sent),
  ],
];

/** Runs a call against an API whose every answer is the JSON `"unexpected"`. */
async function requestsOf(
  call: Call,
  requests: { body: unknown; line: string }[] = [],
) {
  const stub = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const { body } = init ?? {};
        requests.push({
          body: typeof body === "string" ? JSON.parse(body) : body,
          line: `${init?.method} ${String(input).replace("http://api.test", "")}`,
        });
        return Response.json("unexpected");
      },
      { preconnect: () => {} },
    ),
  );
  try {
    const answer = await call(new ApiClient("http://api.test"));
    return { answer, requests };
  } finally {
    stub.mockRestore();
  }
}

for (const [line, call, body] of [
  ...WITHOUT_BODY,
  ...WITH_BODY.map(([at, run, as = sent]) => [at, run, as] as const),
]) {
  const [, method] = /\bapi\s*\.(\w+)/.exec(String(call)) ?? [];
  test(`${method} sends ${line} once and refuses an answer of another shape`, async () => {
    const { answer, requests } = await requestsOf(call);
    expect(requests).toEqual([{ body, line }]);
    if (answer === null) return;
    // A policy that was sent may be in force, whatever came back.
    const kind =
      method === "commitOrganizationGroupPolicyResult"
        ? "outcome-unknown"
        : "shape";
    expect(answer).toMatchObject({ kind, ok: false });
  });
}

test("an identifier the operation refuses is never sent", async () => {
  const requests: { body: unknown; line: string }[] = [];
  for (const call of [
    (api) => api.getMultipartBlobStage("invalid"),
    (api) => api.getOrganizationDataUsageResult("invalid"),
    (api) => api.getPrincipalMemberEnvelopesResult("group", "invalid", HASH),
    (api) => api.getContainerKekLog("container", { afterKeyEpoch: 0 }),
  ] satisfies Call[]) {
    await expect(
      requestsOf(async (api) => call(api), requests),
    ).rejects.toThrow(/^Invalid (path|query) parameters for /);
  }
  expect(requests).toEqual([]);
});

test("a Stripe call keeps the options its caller gives", async () => {
  const errors: string[] = [];
  await requestsOf(async (api) => {
    api.setOnError((message) => errors.push(message));
    await api.getStripeCheckoutOptions(ORGANIZATION, { reportErrors: false });
    expect(errors).toEqual([]);
    await api.getStripeCheckoutOptions(ORGANIZATION);
  });
  expect(errors).toHaveLength(1);
});
