import { afterEach, expect, test } from "bun:test";
import { waitFor } from "@testing-library/react";
import {
  createTinySvgImageFile,
  uploadExplorerFile,
} from "../../../test/helpers/explorerUpload";
import { registerAndWaitForUserId } from "../../../test/helpers/identityPaneTestUtils";
import {
  listProxiedApiRequests,
  listProxiedStorageRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../test/helpers/msw/server";
import {
  cleanupPaneTestEnvironment,
  generateIdentityAndWaitForDb,
  openExplorer,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
  renderPane,
  waitForPaneRuntimeToSettle,
} from "../../../test/helpers/paneTestUtils";
import {
  expectProxiedApiRequestBudget,
  type ProxiedApiRequestBudget,
  profileProxiedApiRequests,
} from "../../../test/helpers/proxiedApiRequestBudget";
import { waitForPersonalBootstrap } from "../../../test/helpers/waitForPersonalBootstrap";

afterEach(async () => {
  await cleanupPaneTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

// Baseline for the request volume produced by attaching a single small image
// via Explorer's container "Upload" action. Measured as the delta after the
// registered pane and explorer have already settled their bootstrap sync, so
// this only covers the upload itself (local import -> document sync -> blob
// bytes upload -> attachment binding). Run with DUAL_PANE_REQUEST_PROFILE=1 to
// print the observed volume when re-baselining. The document create sends its
// manifest hash alone: 34,525 request bytes, with each content-key bundle and
// envelope naming its epoch's content-key commitment (about 35,073 with the
// manifest, which exceeds this ceiling).
const EXPLORER_UPLOAD_BODY_BYTES = { request: 34_800, response: 2_300 };

const EXPLORER_SINGLE_FILE_UPLOAD_REQUEST_BUDGET: ProxiedApiRequestBudget = {
  // Seven mutation/blob requests and three directory discovery reads (one per
  // workflow operation) measured 10 calls; the stage now carries its part
  // upload source and the bind completes it, two fewer calls (measured 8).
  // Held bytes match the authenticated attachment intent, so local settlement
  // needs no binding listing. The bind carries the document's deferred first
  // update, so neither that sync nor its directory discovery read is sent
  // (measured 8 before, 6 after). The create and the attachment upload run in
  // one sync drain and share its policy operation, so one discovery read
  // serves both (measured 5 before signed storage, 4 now that part bytes go
  // directly to object storage). The fifth request is the root projection read
  // allowed below, for the ordering its comment names.
  total: 5,
  // Each discovery read names the held directory head and receives that head
  // alone. The carried update moves the sync's 9.7 KB into the bind request.
  // The bind acknowledges its KEK targets by hash instead of echoing them
  // (1,730 -> 814 B), and the drain's single discovery read leaves 2.1 KB
  // received (34.8 KB sent), with no writer-projection read; keep about 10%
  // headroom. An allowed projection read's bytes are added on top where the
  // budget is checked.
  bodyBytes: EXPLORER_UPLOAD_BODY_BYTES,
  byRequest: {
    // Completed public stages of the cited heads need no confirmation read.
    "GET /principals/history": 0,
    // The sync drain discovers the server-current directory head once for
    // both the create and the bind; its completed directory and Admins stages
    // need no pinned read.
    "GET /principals/organization/:organizationId/policy": 1,
    "GET /principals/group/:groupId/policy": 0,
    // Create the image document shell, then upload + bind its attachment
    // blob. The bind commits the held-back first content update after its
    // binding, so no document sync follows. A small encrypted blob is one
    // multipart part. Its upload source rides on the stage response, and the
    // bind completes the stage, so neither a per-part authorization nor a
    // completion request is sent.
    "POST /documents": 1,
    "POST /blobs/stages/multipart": 1,
    "POST /blobs/stages/multipart/:stageId/parts/:partNumber/upload": 0,
    "PUT /blobs/stages/multipart/:stageId/parts/:partNumber/bytes": 0,
    "POST /blobs/:blobId/attachment-bindings": 1,
    "POST /documents/:documentId/sync": 0,
    "GET /documents/:documentId/attachments": 0,
    // With system bootstrap decoupled from Explorer startup, the upload path may
    // be the first writer to need the root container projection in this settled
    // test window.
    "POST /containers/writer-projections/query": 1,
    // Nothing lists the active container after this session's own upload.
    // A hint for the document was what listed it, and none reaches the
    // author: the bind's `document_update_created` names its origin session,
    // `WsEventRouter.routeHint` skips that session's socket, and
    // `enqueueReconciliationForEvents` would drop a first echo through
    // `consumeOriginatedDocument`. The reconciler's other triggers are a
    // regained or acknowledged connection, which this settled window has
    // none of, and hydration or navigation, which `enqueueContainer` drops
    // for a lane already discovered this session (measured 0 in every run).
    "POST /containers/documents/query": 0,
  },
};

function uploadedAttachmentBindingSucceeded(startIndex: number): boolean {
  return listProxiedApiRequests()
    .slice(startIndex)
    .some(
      (request) =>
        request.method === "POST" &&
        request.status === 200 &&
        /\/blobs\/[^/]+\/attachment-bindings/u.test(request.url),
    );
}

test(
  "explorer single-file upload baselines attachment request volume",
  async () => {
    useTestApiAppHandlers();
    const view = renderPane();

    await generateIdentityAndWaitForDb(view);
    await registerAndWaitForUserId(view);
    const explorer = await openExplorer(view);

    await waitForPersonalBootstrap();

    const uploadRequestStartIndex = listProxiedApiRequests().length;
    const storageRequestStartIndex = listProxiedStorageRequests().length;
    uploadExplorerFile(view, explorer, "/", createTinySvgImageFile());

    // The upload import is fire-and-forget; wait until the attachment blob has
    // actually been bound on the server before settling and measuring volume.
    await waitFor(
      () => {
        expect(
          uploadedAttachmentBindingSucceeded(uploadRequestStartIndex),
        ).toBe(true);
      },
      { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
    );
    await waitForPaneRuntimeToSettle(PANE_LONG_ASYNC_TEST_TIMEOUT_MS);

    profileProxiedApiRequests(
      "explorer single-file upload",
      uploadRequestStartIndex,
    );
    const uploadRequests = listProxiedApiRequests().slice(
      uploadRequestStartIndex,
    );
    // The one allowed root projection read is not part of the upload's
    // acknowledgements; when it happens, its bytes ride on top of the ceiling
    // so the bind's hash-form acknowledgement stays tightly pinned.
    const projectionResponseBytes = uploadRequests
      .filter(
        (request) =>
          request.method === "POST" &&
          new URL(request.url, "http://localhost").pathname ===
            "/containers/writer-projections/query",
      )
      .reduce((sum, request) => sum + request.responseBodyBytes, 0);
    expectProxiedApiRequestBudget(
      "explorer single-file upload",
      uploadRequests,
      {
        ...EXPLORER_SINGLE_FILE_UPLOAD_REQUEST_BUDGET,
        bodyBytes: {
          request: EXPLORER_UPLOAD_BODY_BYTES.request,
          response:
            EXPLORER_UPLOAD_BODY_BYTES.response + projectionResponseBytes,
        },
      },
    );
    const storageRequests = listProxiedStorageRequests().slice(
      storageRequestStartIndex,
    );
    expect(
      storageRequests.map(
        (request) =>
          `${request.method} ${new URL(request.url).pathname} ${request.status}`,
      ),
    ).toEqual(["PUT /upload-part 200"]);

    view.unmount();
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);
