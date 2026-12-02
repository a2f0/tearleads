import { createMockRequestFailure } from "@tearleads/test-utils";
import type { ContainerCreateWithMetadataDocumentRequest } from "@tearleads/validators/request";
import {
  isContainerCreateWithMetadataDocumentResponse,
  isPrincipalPolicyStaleErrorResponse,
} from "@tearleads/validators/response";
import { routeApp } from "../../src/routeApp";

export async function routeSdkCreateContainerWithMetadataDocumentResult(
  token: string,
  request: ContainerCreateWithMetadataDocumentRequest,
) {
  const response = await routeApp.request(
    "/containers/with-metadata-document",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(request),
    },
  );
  const value: unknown = await response.json();
  if (response.ok && isContainerCreateWithMetadataDocumentResponse(value)) {
    return { data: value, ok: true as const };
  }
  const code = Reflect.get(Object(value), "code");
  const error = Reflect.get(Object(value), "error");
  return createMockRequestFailure({
    ...(typeof code === "string" ? { code } : {}),
    message:
      typeof error === "string"
        ? error
        : `Container create failed: ${JSON.stringify(value)}`,
    method: "POST",
    path: "/containers/with-metadata-document",
    ...(isPrincipalPolicyStaleErrorResponse(value)
      ? { stalePrincipalHeads: value.principalHeads }
      : {}),
    status: response.status,
  });
}
