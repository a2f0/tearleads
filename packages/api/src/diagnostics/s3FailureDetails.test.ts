import { expect, test } from "bun:test";
import { AccessDenied, NoSuchKey } from "@aws-sdk/client-s3";
import { captureSanitizedDiagnosticsEvent } from "../../test/helpers/diagnostics/sentryTestHarness";

test.each([
  [AccessDenied, 403, "object storage access denied"],
  [NoSuchKey, 404, "object storage object missing"],
] as const)(
  "AWS %p failures retain safe details without storage identifiers",
  async (Exception, status, label) => {
    const secret = "SYNTHETIC_PRIVATE_BUCKET_KEY_REQUEST_ID";
    const error = new Exception({
      message: secret,
      $metadata: { httpStatusCode: status, requestId: secret },
    });
    const event = await captureSanitizedDiagnosticsEvent({
      error,
      operation: "blob.maintenance",
      secret,
      source: "background-error",
    });
    expect(event.tags).toMatchObject({
      api_error_code: error.name,
      api_error_status: String(status),
    });
    expect(event.exception?.values[0]?.value).toBe(
      `API blob maintenance failed: ${label} (${error.name}) [HTTP ${status}]`,
    );
  },
);
