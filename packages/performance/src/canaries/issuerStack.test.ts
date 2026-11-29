import { expect, test } from "bun:test";
import { issuerFrames } from "./issuerStack";

const root = "/Users/someone/checkout";

test("names the caller above the API client's transport frames", () => {
  const stack = [
    "Error",
    `    at wrappedFetch (${root}/packages/performance/src/canaries/payloadAuditPreload.ts:71:18)`,
    `    at measureApiRequest (${root}/packages/api-client/src/measureApiRequest.ts:52:28)`,
    `    at fetchResponseRequest (${root}/packages/api-client/src/apiRequestRuntime.ts:389:24)`,
    `    at makeResponseRequest (${root}/packages/api-client/src/apiRequestRuntime.ts:288:31)`,
    `    at requestResponseResult (${root}/packages/api-client/src/operationTransport.ts:220:26)`,
    `    at listOrganizationMemberships (${root}/packages/client-sdk/src/client/organizations/memberships.ts:40:12)`,
    `    at ${root}/node_modules/react-dom/cjs/react-dom.development.js:100:1`,
    `    at refreshMemberships (${root}/packages/app/src/providers/sdk/serverEventsBinding.ts:275:9)`,
    "    at processTicksAndRejections (native:7:39)",
  ].join("\n");

  expect(issuerFrames(stack)).toBe(
    "at listOrganizationMemberships packages/client-sdk/src/client/organizations/memberships.ts:40:12" +
      " <- at refreshMemberships packages/app/src/providers/sdk/serverEventsBinding.ts:275:9",
  );
});

test("keeps the transport frames of a request the transport issues itself", () => {
  const stack = [
    "Error",
    `    at refreshSession (${root}/packages/api-client/src/sessionRefresh.ts:10:5)`,
    `    at ${root}/packages/api-client/src/apiRequestRuntime.ts:300:7`,
  ].join("\n");

  expect(issuerFrames(stack)).toBe(
    "at refreshSession packages/api-client/src/sessionRefresh.ts:10:5" +
      " <- at packages/api-client/src/apiRequestRuntime.ts:300:7",
  );
});

test("keeps at most six caller frames and nothing outside the repository", () => {
  const frames = Array.from(
    { length: 9 },
    (_, index) =>
      `    at step${index} (${root}/packages/client-sdk/src/sync/step${index}.ts:1:1)`,
  );
  const kept = issuerFrames(["Error", ...frames, "    at native"].join("\n"));
  expect(kept.split(" <- ")).toHaveLength(6);
  expect(kept).toStartWith("at step0 packages/client-sdk/src/sync/step0.ts");
  expect(kept).not.toContain(root);
  expect(issuerFrames("Error\n    at native")).toBe("");
});
