import { expect } from "bun:test";
import type { TestUser } from "@tearleads/test-utils";
import {
  type ContainerKekLogResponse,
  isContainerKekLogResponse,
} from "@tearleads/validators/response";
import { routeApp } from "../../../src/routeApp";
import { bootstrapRoot } from "../keyingWriterProjectionKit";
import { postJson } from "./containerMutationRoutes";
import { buildRootContainerRekeyMutation } from "./containerRekey";

/**
 * Reads a wire-record field. A variable key satisfies both the index-signature
 * rule and the literal-key lint, which disagree about `record.field`.
 */
export function wrapField(wrap: Record<string, unknown>, key: string): unknown {
  return wrap[key];
}

/** `GET /containers/:containerId/kek-log`, signed in when `token` is given. */
export async function getKekLog(
  containerId: string,
  token?: string,
  query = "",
): Promise<Response> {
  return routeApp.request(
    `/containers/${containerId}/kek-log${query}`,
    token ? { headers: { Authorization: `Bearer ${token}` } } : {},
  );
}

/** A kek-log page that must be served: fails on any other status or shape. */
export async function readKekLog(
  containerId: string,
  token: string,
  query = "",
): Promise<ContainerKekLogResponse> {
  const response = await getKekLog(containerId, token, query);
  expect(response.status, await response.clone().text()).toBe(200);
  const body: unknown = await response.json();
  if (!isContainerKekLogResponse(body)) {
    throw new Error(`Expected a kek-log page: ${JSON.stringify(body)}`);
  }
  return body;
}

/** Whether any epoch of the log serves an envelope addressed to `recipientId`. */
export function servesEnvelopeTo(
  log: ContainerKekLogResponse,
  recipientId: string,
): boolean {
  return log.epochs.some((epoch) =>
    epoch.wraps.some((wrap) => wrapField(wrap, "recipientId") === recipientId),
  );
}

/** Bootstraps the owner's root and commits two rekeys: key epochs 1 to 3. */
export async function rotateRootTwice(owner: TestUser) {
  const root = await bootstrapRoot(owner);
  const firstRekey = await buildRootContainerRekeyMutation({
    previous: root,
    signer: owner,
  });
  const secondRekey = await buildRootContainerRekeyMutation({
    previous: firstRekey.container,
    signer: owner,
  });

  for (const rekey of [firstRekey, secondRekey]) {
    const response = await postJson({
      path: `/containers/${root.kekState.containerId}/rekey`,
      request: rekey.request,
      token: owner.token,
    });
    expect(response.status).toBe(200);
  }

  return { firstRekey, root, secondRekey };
}
