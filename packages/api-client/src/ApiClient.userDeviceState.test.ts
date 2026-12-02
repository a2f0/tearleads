import { expect } from "bun:test";
import { HttpResponse, http } from "msw";
import {
  apiBaseUrl,
  server,
  testApiClient,
} from "../test/helpers/apiClientTestHarness";
import { ApiClient } from "./ApiClient";

const userId = "22222222-2222-4222-8222-222222222222";
const head = { stateHash: "a".repeat(64), userId, version: 3 };

testApiClient("a chain page is read after the version held", async () => {
  const queries: (string | null)[] = [];
  server.use(
    http.get(`${apiBaseUrl}/auth/device-states/${userId}`, ({ request }) => {
      queries.push(new URL(request.url).searchParams.get("afterVersion"));
      return HttpResponse.json({ head, links: [] });
    }),
  );
  const client = new ApiClient(apiBaseUrl);

  expect(await client.getUserDeviceChainResult(userId)).toMatchObject({
    data: { head, links: [] },
    ok: true,
  });
  await client.getUserDeviceChainResult(userId, 2);
  expect(queries).toEqual(["0", "2"]);
});

testApiClient("a user with no chain has no keys", async () => {
  server.use(
    http.get(`${apiBaseUrl}/auth/device-state/keys`, () =>
      HttpResponse.json({ error: "User has no device chain" }, { status: 404 }),
    ),
  );
  const result = await new ApiClient(apiBaseUrl).getUserDeviceKeysResult();
  expect(result).toMatchObject({ ok: false, status: 404 });
});
