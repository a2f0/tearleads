import type { UserDeviceStateBundle } from "@tearleads/crypto";
import { routeApp } from "../../../src/routeApp";

export function commitUserDeviceState(
  bundle: UserDeviceStateBundle | object,
  token: string,
  app = routeApp,
): Promise<Response> {
  return Promise.resolve(
    app.request("/auth/device-state", {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(bundle),
    }),
  );
}

export function fetchUserDeviceChain(
  userId: string,
  token: string,
  afterVersion?: number,
): Promise<Response> {
  const query =
    afterVersion === undefined ? "" : `?afterVersion=${afterVersion}`;
  return Promise.resolve(
    routeApp.request(`/auth/device-states/${userId}${query}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    }),
  );
}

export function fetchUserDeviceKeys(token: string): Promise<Response> {
  return Promise.resolve(
    routeApp.request("/auth/device-state/keys", {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    }),
  );
}
