import { expect } from "bun:test";
import { HttpResponse, http } from "msw";
import {
  apiBaseUrl,
  server,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import { ApiClient } from "../../ApiClient";

const userId = "11111111-1111-4111-8111-111111111111";
const identity = {
  createdAt: "2026-10-01T00:00:00.000Z",
  defaultOrganizationId: "22222222-2222-4222-8222-222222222222",
  deletedAt: null,
  isRoot: false,
  lastActiveAt: null,
  registrationSourceIpAddress: null,
  signingKeyFingerprint: "ab".repeat(32),
  suspendedAt: "2026-10-22T00:00:00.000Z",
  userId,
};

testApiClient("root suspension transport places and lifts", async () => {
  const methods: string[] = [];
  server.use(
    http.put(`${apiBaseUrl}/root/identities/${userId}/suspension`, () => {
      methods.push("PUT");
      return HttpResponse.json({ identity });
    }),
    http.delete(`${apiBaseUrl}/root/identities/${userId}/suspension`, () => {
      methods.push("DELETE");
      return HttpResponse.json({
        identity: { ...identity, suspendedAt: null },
      });
    }),
  );
  const client = new ApiClient(apiBaseUrl);

  expect(await client.suspendRootIdentityResult(userId)).toEqual({
    data: { identity },
    ok: true,
  });
  expect(await client.liftRootIdentitySuspensionResult(userId)).toEqual({
    data: { identity: { ...identity, suspendedAt: null } },
    ok: true,
  });
  expect(methods).toEqual(["PUT", "DELETE"]);
});
