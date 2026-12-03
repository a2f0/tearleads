import { expect, test } from "bun:test";
import type { ApiClient, RequestFailure } from "@tearleads/api-client";
import { ProjectionDependencyUnavailableError } from "../shared/dependencyUnavailable";
import {
  createApiUserDeviceChainSource,
  createApiUserIdentitySource,
} from "./apiAdapter";

type IdentityApi = Pick<
  ApiClient,
  "evictUserIdentity" | "getUserIdentity" | "getUserIdentityRequestFailure"
>;

function failedIdentityApi(
  kind: RequestFailure["kind"],
  status: number | null = kind === "http" ? 404 : 200,
): IdentityApi {
  return {
    evictUserIdentity: () => undefined,
    getUserIdentity: async () => null,
    getUserIdentityRequestFailure: () => ({
      kind,
      message: "request failed",
      method: "GET",
      ok: false,
      path: "/auth/user-identity/user-1",
      report: () => undefined,
      status,
      statusText: status === 404 ? "Not Found" : "",
    }),
  };
}

test("identity API adapter promotes malformed successful responses to hard failures", async () => {
  for (const kind of ["json", "shape"] as const) {
    const source = createApiUserIdentitySource(failedIdentityApi(kind));
    await expect(source.load("user-1")).rejects.toMatchObject({
      code: "invalid_shape",
    });
  }
});

test("identity API adapter retains a server-asserted not-found result", async () => {
  const source = createApiUserIdentitySource(failedIdentityApi("http"));
  await expect(source.load("user-1")).resolves.toBeNull();
});

test("identity API adapter reports transport and non-404 failures as unavailable", async () => {
  for (const api of [
    failedIdentityApi("network", null),
    failedIdentityApi("http", 401),
    failedIdentityApi("http", 503),
  ]) {
    const source = createApiUserIdentitySource(api);
    await expect(source.load("user-1")).rejects.toMatchObject({
      name: "ProjectionDependencyUnavailableError",
    });
  }
});

test("identity API adapter treats an unrecorded null result as not found", async () => {
  const source = createApiUserIdentitySource({
    ...failedIdentityApi("http"),
    getUserIdentityRequestFailure: () => null,
  });
  await expect(source.load("user-1")).resolves.toBeNull();
});

test("identity API adapter delegates scoped cache invalidation", () => {
  const evicted: string[] = [];
  const source = createApiUserIdentitySource({
    ...failedIdentityApi("http"),
    evictUserIdentity: (userId) => evicted.push(userId),
  });

  source.invalidate("user-1");

  expect(evicted).toEqual(["user-1"]);
});

function chainApi(
  failure: { kind: RequestFailure["kind"]; status: number | null } | null,
): Pick<ApiClient, "getUserDeviceChainResult"> {
  return {
    getUserDeviceChainResult: async (userId) =>
      failure
        ? {
            ...failure,
            message: "request failed",
            method: "GET",
            ok: false,
            path: `/auth/device-states/${userId}`,
            report: () => undefined,
            statusText: "",
          }
        : { data: { head: null, links: [] }, ok: true },
  };
}

test("the device chain adapter serves a page and tells malformed from unreachable", async () => {
  await expect(
    createApiUserDeviceChainSource(chainApi(null)).loadPage("user-1", 0),
  ).resolves.toEqual({ head: null, links: [] });
  for (const kind of ["json", "shape"] as const) {
    await expect(
      createApiUserDeviceChainSource(chainApi({ kind, status: 200 })).loadPage(
        "user-1",
        0,
      ),
    ).rejects.toMatchObject({ code: "invalid_shape" });
  }
  for (const failure of [
    { kind: "http", status: 503 },
    { kind: "http", status: 404 },
    { kind: "network", status: null },
  ] as const) {
    await expect(
      createApiUserDeviceChainSource(chainApi(failure)).loadPage("user-1", 0),
    ).rejects.toBeInstanceOf(ProjectionDependencyUnavailableError);
  }
});
