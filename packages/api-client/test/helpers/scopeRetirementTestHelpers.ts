import { SESSION_ERROR_CODES } from "@tearleads/validators/response";
import { HttpResponse, http } from "msw";
import { ApiClient } from "../../src/ApiClient";
import { apiBaseUrl, createDeferred, server } from "./apiClientTestHarness";

/** A host can retire a caller by switching organization or by signing in again. */
export const scopeRetirements = {
  "organization change": (scope: { current: boolean }) => {
    scope.current = false;
  },
  "independent sign-in": (_scope: { current: boolean }, client: ApiClient) => {
    client.setAuthToken("identity-b", { boundary: "replacement" });
  },
} as const;

function expiredSessionResponse() {
  return HttpResponse.json(
    { code: SESSION_ERROR_CODES.refreshRequired, error: "Expired session" },
    { status: 401 },
  );
}

export function createRenewingApiClient() {
  const client = new ApiClient(apiBaseUrl);
  client.setAuthToken("identity-a");
  const renewals = { count: 0 };
  client.setOnSessionExpired(() => {
    renewals.count += 1;
    client.setAuthToken("identity-a-renewed");
    return true;
  });
  return { client, renewals };
}

export function stubExpiringProjectionPost(
  path: string,
  nextReply: () => Response = expiredSessionResponse,
) {
  const entered = createDeferred<void>();
  const release = createDeferred<void>();
  let gets = 0;
  server.use(
    http.post(path, async () => {
      gets += 1;
      if (gets === 1) {
        entered.resolve();
        await release.promise;
        return expiredSessionResponse();
      }
      return nextReply();
    }),
  );
  return {
    entered: entered.promise,
    getCount: () => gets,
    release: () => release.resolve(),
  };
}
