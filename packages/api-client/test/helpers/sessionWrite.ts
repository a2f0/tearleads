import { HttpResponse, http } from "msw";
import type { ApiClient } from "../../src/ApiClient";
import type { RequestResultOptions } from "../../src/types";
import {
  createContainerMutationRequest,
  createContainerMutationResponse,
} from "./apiClientTestFactories";
import { apiBaseUrl } from "./apiClientTestHarness";

/** Sends a write that needs a session, for tests of what a session does to it. */
export function sendSessionWrite(
  client: ApiClient,
  options?: RequestResultOptions,
) {
  return client.rekeyContainerResult(
    "target",
    createContainerMutationRequest(),
    options,
  );
}

/** Answers the write of `sendSessionWrite`. */
export function onSessionWrite(answer: Parameters<typeof http.post>[1]) {
  return http.post(`${apiBaseUrl}/containers/target/rekey`, answer);
}

export function sessionWriteAnswer() {
  return HttpResponse.json(createContainerMutationResponse());
}
