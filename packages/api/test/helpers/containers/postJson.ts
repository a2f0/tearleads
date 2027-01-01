import { routeApp } from "../../../src/routeApp";

/** Posts `request` as JSON as `token`'s session, to `app` or the default API. */
export async function postJson(input: {
  readonly app?: typeof routeApp;
  readonly path: string;
  readonly request: unknown;
  readonly token: string;
}): Promise<Response> {
  return (input.app ?? routeApp).request(input.path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${input.token}`,
    },
    body: JSON.stringify(input.request),
  });
}
