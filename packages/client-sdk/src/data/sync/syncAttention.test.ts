import { expect, test } from "bun:test";
import { createClientSyncServiceClient } from "@tearleads/core";
import { defaultCoreTransport } from "@tearleads/core/wasm";
import {
  isSyncRefusalCode,
  parseSyncAttentionCategory,
  parseSyncRefusalCode,
  SYNC_ATTENTION_CATEGORIES,
  SYNC_REFUSAL_CODES,
} from "./syncAttention";

const rustSyncClient = createClientSyncServiceClient(defaultCoreTransport);

test("every sync refusal code maps to a valid attention category in Rust core", () => {
  const categorySet = new Set<string>(SYNC_ATTENTION_CATEGORIES);
  for (const code of SYNC_REFUSAL_CODES) {
    expect(isSyncRefusalCode(code)).toBe(true);
    expect(parseSyncRefusalCode(code)).toBe(code);
    const classified = rustSyncClient.classifySyncRefusal({
      refusalCode: code,
    });
    expect(classified.valid).toBe(true);
    expect(categorySet.has(classified.attentionCategory)).toBe(true);
    expect<string | null>(
      parseSyncAttentionCategory(classified.attentionCategory),
    ).toBe(classified.attentionCategory);
  }
  expect(
    rustSyncClient.classifySyncRefusal({
      refusalCode: "foreign_document_create",
    }).attentionCategory,
  ).toBe("sync-problem");
  expect(isSyncRefusalCode("not_a_real_code")).toBe(false);
  expect(parseSyncRefusalCode(null)).toBeNull();
  expect(parseSyncRefusalCode("")).toBeNull();
});

/** The engine's own refusal classifier, through the same core call. */
function classifySyncSubmitRefusal(failure: {
  readonly code?: string;
  readonly message: string;
  readonly status: number | null;
}): string {
  return rustSyncClient.classifySyncSubmitRefusal({
    code: failure.code ?? "",
    hasStatus: failure.status !== null,
    message: failure.message,
    status: failure.status ?? 0,
  }).refusalCode;
}

test("classifies HTTP and workflow refusals into exact typed codes", () => {
  expect(
    classifySyncSubmitRefusal({ message: "Payment required", status: 402 }),
  ).toBe("billing_paused");
  expect(
    classifySyncSubmitRefusal({
      code: "organization_two_factor_required",
      message: "2FA required",
      status: 403,
    }),
  ).toBe("two_factor_required");
  expect(classifySyncSubmitRefusal({ message: "Forbidden", status: 403 })).toBe(
    "write_access_denied",
  );
  expect(
    classifySyncSubmitRefusal({
      code: "unauthorized",
      message: "Read-only path",
      status: 403,
    }),
  ).toBe("write_access_denied");
  expect(
    classifySyncSubmitRefusal({
      code: "document_sync_request_too_large",
      message: "Oversized update",
      status: null,
    }),
  ).toBe("request_too_large");
  expect(
    classifySyncSubmitRefusal({
      code: "container_carried_rekey_limit_reached",
      message: "Cap reached",
      status: 409,
    }),
  ).toBe("carried_rekey_limit_reached");
  expect(
    classifySyncSubmitRefusal({
      code: "container_path_too_deep",
      message: "Too deep",
      status: 409,
    }),
  ).toBe("path_too_deep");
  expect(
    classifySyncSubmitRefusal({
      code: "container_not_found",
      message: "Gone",
      status: 404,
    }),
  ).toBe("destination_deleted");
  expect(
    classifySyncSubmitRefusal({
      code: "document_ancestor_repair_inaccessible",
      message: "Stale ancestor",
      status: null,
    }),
  ).toBe("ancestor_repair_inaccessible");
  expect(
    classifySyncSubmitRefusal({
      code: "document_sync_peer_owned",
      message: "Peer owned",
      status: 409,
    }),
  ).toBe("peer_ownership_terminal");
  expect(classifySyncSubmitRefusal({ message: "Not found", status: 404 })).toBe(
    "remote_not_found_uncoded",
  );
  expect(
    classifySyncSubmitRefusal({
      message:
        "Document content key epoch exceeds MAX_DOCUMENT_CONTENT_KEY_EPOCH (65536)",
      status: 400,
    }),
  ).toBe("key_epoch_limit");
  expect(
    classifySyncSubmitRefusal({ message: "Internal error", status: 500 }),
  ).toBe("server_rejected");
  // Unknown or forged server codes matching client refusal names do not bypass classification.
  expect(
    classifySyncSubmitRefusal({
      code: "remotely_purged",
      message: "Unexpected error",
      status: 500,
    }),
  ).toBe("server_rejected");
  expect(
    classifySyncSubmitRefusal({
      code: "document_sync_rekey_exhausted",
      message: "Exhausted",
      status: 409,
    }),
  ).toBe("rekey_attempts_exhausted");
});

test("ranks attention categories by severity in Rust core", () => {
  const priorityOf = (refusalCode: string) =>
    rustSyncClient.classifySyncRefusal({ refusalCode }).priority;
  expect(priorityOf("server_rejected")).toBeLessThan(
    priorityOf("write_access_denied"),
  );
  expect(priorityOf("write_access_denied")).toBeLessThan(
    priorityOf("request_too_large"),
  );
  expect(priorityOf("request_too_large")).toBeLessThan(
    priorityOf("billing_paused"),
  );
});
