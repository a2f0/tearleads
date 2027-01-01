import { expect, test } from "bun:test";
import { normalizeScenarioRoute } from "./routeNormalize";

test("normalizes keying, revocation, and DEK-log routes", () => {
  const cases: readonly (readonly [string, string])[] = [
    [
      "put http://127.0.0.1:4123/organizations/org-1/groups/grp-2/policy-commit",
      "PUT /organizations/:organizationId/groups/:groupId/policy-commit",
    ],
    [
      "POST http://127.0.0.1:4123/containers/c-123/revoke",
      "POST /containers/:containerId/revoke",
    ],
    [
      "GET http://127.0.0.1:4123/documents/doc-1/dek-log?afterKeyEpoch=1",
      "GET /documents/:documentId/dek-log",
    ],
    [
      "GET http://127.0.0.1:4123/principals/group/g-1/history?since=1",
      "GET /principals/group/:principalId/history",
    ],
    [
      "POST /api/containers/550e8400-e29b-41d4-a716-446655440000/custom",
      "POST /containers/:id/custom",
    ],
    [
      "POST http://127.0.0.1:4123/containers/c-1/rekey",
      "POST /containers/:containerId/rekey",
    ],
    [
      "GET http://127.0.0.1:4123/containers/c-1/kek-log",
      "GET /containers/:containerId/kek-log",
    ],
    [
      "GET http://127.0.0.1:4123/principals/group/g-1/policy/member-envelopes",
      "GET /principals/group/:principalId/policy/member-envelopes",
    ],
    [
      "GET http://127.0.0.1:4123/organizations/org-1/policy-history",
      "GET /organizations/:organizationId/policy-history",
    ],
    [
      "POST http://127.0.0.1:4123/documents/d-1/purge",
      "POST /documents/:documentId/purge",
    ],
    [
      "GET http://127.0.0.1:4123/documents/d-1/purge-proof",
      "GET /documents/:documentId/purge-proof",
    ],
    [
      "DELETE http://127.0.0.1:4123/containers/c-1",
      "DELETE /containers/:containerId",
    ],
    [
      "POST http://127.0.0.1:4123/containers/with-metadata-document",
      "POST /containers/with-metadata-document",
    ],
  ];
  for (const [request, expected] of cases) {
    const [method = "", url = ""] = request.split(" ");
    expect(normalizeScenarioRoute(method, url)).toBe(expected);
  }
});
