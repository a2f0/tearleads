import { expect } from "bun:test";
import { KeyingVerificationError } from "@tearleads/crypto";
import { http } from "msw";
import {
  apiBaseUrl,
  server,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import {
  createErrorTrackingClient,
  droppedJsonStreamResponse,
  expiredSessionResponse,
} from "../../../test/helpers/client/httpTestHelpers";
import { ApiClient } from "../../ApiClient";

testApiClient(
  "identity integrity failures propagate from renewal",
  async () => {
    const mismatch = new KeyingVerificationError(
      "equivocation",
      "Local identity does not match its durable pin",
    );
    server.use(
      http.get(`${apiBaseUrl}/auth/user-identity/:userId`, () =>
        expiredSessionResponse("Session expired", "Unauthorized"),
      ),
    );

    const client = new ApiClient(apiBaseUrl);
    client.setAuthToken("stale-token");
    client.setOnSessionExpired(async () => {
      throw mismatch;
    });

    await expect(client.getUserIdentity("user-1")).rejects.toBe(mismatch);
  },
);

testApiClient(
  "a user identity body dropped mid-stream is unavailable, not malformed",
  async () => {
    server.use(
      http.get(`${apiBaseUrl}/auth/user-identity/:userId`, () =>
        droppedJsonStreamResponse('{"userId":'),
      ),
    );

    const { client, networkErrors } = createErrorTrackingClient();
    expect(await client.getUserIdentity("user-1")).toBeNull();
    expect(client.getUserIdentityRequestFailure("user-1")).toMatchObject({
      kind: "network",
    });
    expect(networkErrors.count).toBe(1);
  },
);

testApiClient(
  "a typed-operation body dropped mid-stream signals a network error",
  async () => {
    server.use(
      http.get(`${apiBaseUrl}/`, () => droppedJsonStreamResponse('{"status":')),
    );

    const { client, networkErrors } = createErrorTrackingClient();
    await expect(client.getHealth()).resolves.toBeNull();
    expect(networkErrors.count).toBe(1);
  },
);
