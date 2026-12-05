// Every route that accepts an update holds it, whole, to what one sync
// request may carry, so a response page always has room to serve it with
// what the server adds.
import { expect, test } from "bun:test";
import {
  MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS,
  MAX_DOCUMENT_SYNC_REQUEST_BYTES,
  MAX_DOCUMENT_SYNC_RESPONSE_UPDATE_PAGE_BYTES,
} from "../util";

// The largest update a write route accepts is one sync request's bytes. The
// server serves an update with a few fields of its own and, to a reader that
// holds another target set, the document's content-key targets. A response
// page's share for updates holds all of that with room to spare, so no
// accepted update is one no page can serve.
test("a response page's update share holds the largest accepted update as it is served", () => {
  const largestAcceptedUpdate = MAX_DOCUMENT_SYNC_REQUEST_BYTES;
  // What a served update adds to the one that was sent: its access epoch,
  // document id, author fingerprint and commit time, and the key targets,
  // each a container id, a manifest hash, a key epoch id and an epoch,
  // allowed a kibibyte apiece here.
  const servedFields = new TextEncoder().encode(
    JSON.stringify({
      accessEpoch: Number.MAX_SAFE_INTEGER,
      authorFingerprint: "f".repeat(64),
      createdAt: "2026-01-01T00:00:00.000Z",
      documentId: "550e8400-e29b-41d4-a716-446655440001",
    }),
  ).byteLength;
  const servedEnvelope =
    servedFields + MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS * 1024;
  expect(largestAcceptedUpdate + servedEnvelope).toBeLessThan(
    MAX_DOCUMENT_SYNC_RESPONSE_UPDATE_PAGE_BYTES,
  );
  // The margin is most of the share, not a coincidence of two ceilings.
  expect(
    MAX_DOCUMENT_SYNC_RESPONSE_UPDATE_PAGE_BYTES -
      (largestAcceptedUpdate + servedEnvelope),
  ).toBeGreaterThan(8 * 1024 * 1024);
});
