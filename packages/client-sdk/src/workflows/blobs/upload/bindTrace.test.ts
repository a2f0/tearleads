import { expect, test } from "bun:test";
import { BLOB_MUTATION_ERROR_CODES } from "@tearleads/validators/response";
import {
  BLOB_BIND_TRACE_ACTIONS,
  BLOB_BIND_TRACE_PATTERN,
  traceBlobBindFailed,
} from "./bindTrace";

const DOCUMENT_ID = "71ed8e12-fd1d-41fe-9c75-6c3a45b653e3";
const BLOB_ID = "2f4f4c84-55d8-4a34-bc98-9c6b31f6d9e0";

function collect(run: (emit: (line: string) => void) => void): string[] {
  const lines: string[] = [];
  run((line) => lines.push(line));
  return lines;
}

test("every emitted blob bind trace line matches the clipboard-safe pattern", () => {
  const lines = collect((emit) => {
    for (const action of BLOB_BIND_TRACE_ACTIONS) {
      traceBlobBindFailed(emit, {
        action,
        blobId: BLOB_ID,
        carried: action === "retry-without-sync",
        code: BLOB_MUTATION_ERROR_CODES.attachmentDocumentChanged,
        documentId: DOCUMENT_ID,
        status: 409,
      });
    }
    traceBlobBindFailed(emit, {
      action: "retry-projection",
      blobId: BLOB_ID,
      carried: false,
      code: BLOB_MUTATION_ERROR_CODES.attachmentAccessStateStale,
      documentId: DOCUMENT_ID,
      status: 409,
    });
    traceBlobBindFailed(emit, {
      action: "stop",
      blobId: BLOB_ID,
      carried: false,
      code: BLOB_MUTATION_ERROR_CODES.containerUnavailable,
      documentId: DOCUMENT_ID,
      status: 409,
    });
    traceBlobBindFailed(emit, {
      action: "stop",
      blobId: BLOB_ID,
      carried: false,
      code: undefined,
      documentId: DOCUMENT_ID,
      status: null,
    });
  });

  expect(lines).toHaveLength(BLOB_BIND_TRACE_ACTIONS.length + 3);
  for (const line of lines) {
    expect(line).toMatch(BLOB_BIND_TRACE_PATTERN);
  }
});

test("only allowlisted blob mutation codes are copied; server-supplied strings collapse to other", () => {
  const lines = collect((emit) => {
    traceBlobBindFailed(emit, {
      action: "stop",
      blobId: BLOB_ID,
      carried: false,
      code: "household-refrigerator.jpg",
      documentId: DOCUMENT_ID,
      status: 409,
    });
    traceBlobBindFailed(emit, {
      action: "stop",
      blobId: BLOB_ID,
      carried: true,
      code: "server_invented_code",
      documentId: DOCUMENT_ID,
      status: 409,
    });
  });

  expect(lines).toEqual([
    `blob bind failed document=${DOCUMENT_ID} blob=${BLOB_ID} status=409 code=other carried=false action=stop`,
    `blob bind failed document=${DOCUMENT_ID} blob=${BLOB_ID} status=409 code=other carried=true action=stop`,
  ]);
  for (const line of lines) {
    expect(line).toMatch(BLOB_BIND_TRACE_PATTERN);
  }
});

test("blob bind trace pattern is anchored and rejects untrusted tokens", () => {
  const rejected = [
    `blob bind failed document=${DOCUMENT_ID} blob=${BLOB_ID} status=409 code=none carried=false action=stop file=household-refrigerator.jpg`,
    `PRIVATE blob bind failed document=${DOCUMENT_ID} blob=${BLOB_ID} status=409 code=none carried=false action=stop`,
    `blob bind failed document=${DOCUMENT_ID} blob=${BLOB_ID} status=409 code=household_secret carried=false action=stop`,
    `blob bind failed document=${DOCUMENT_ID} blob=${BLOB_ID} status=409 code=none carried=false action=leak`,
    `blob bind failed document=not-a-uuid blob=${BLOB_ID} status=409 code=none carried=false action=stop`,
    `blob bind failed document=${DOCUMENT_ID} blob=not-a-uuid status=409 code=none carried=false action=stop`,
  ];

  for (const line of rejected) {
    expect(line).not.toMatch(BLOB_BIND_TRACE_PATTERN);
  }
});
