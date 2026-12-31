import { afterEach, expect, spyOn, test } from "bun:test";
import type { EngineClient } from "@tearleads/client-sdk";
import { runEngineRemoteContainerMutation } from "@tearleads/client-sdk/engine-workflows";
import type {
  ListDocumentAttachmentsResponse,
  ListRecoverableDocumentAttachmentsResponse,
} from "@tearleads/validators/response";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import invariant from "invariant";
import {
  createTinySvgImageFile,
  uploadExplorerFile,
} from "../../../../test/helpers/explorer/explorerUpload";
import { registerAndWaitForUserId } from "../../../../test/helpers/identity/identityPaneTestUtils";
import { waitForPersonalBootstrap } from "../../../../test/helpers/identity/waitForPersonalBootstrap";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { openSystemMonitor } from "../../../../test/helpers/openSystemMonitor";
import {
  cleanupPaneTestEnvironment,
  generateIdentityAndWaitForDb,
  openExplorer,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
  renderPane,
  waitForPaneRuntimeToSettle,
} from "../../../../test/helpers/pane/paneTestUtils";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";

const API_BASE_URL = "http://localhost:3001";
const DETACHED_AT = "2026-04-07T00:00:00.000000Z";
// Longer than the read of the incidents that the recovery's start causes. With
// a faster answer that read finds the incident, whatever is announced later.
const API_ANSWER_DELAY_MS = 300;

const engineClientRef: { current: EngineClient | null } = { current: null };
const restoreFetch: Array<() => void> = [];

afterEach(async () => {
  for (const restore of restoreFetch.splice(0)) restore();
  engineClientRef.current = null;
  await cleanupPaneTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

function CaptureEngineClient() {
  engineClientRef.current = useIdentityEngineClient();
  return null;
}

/** Uploads one small image and returns its document once the API holds it. */
async function uploadImage(view: ReturnType<typeof renderPane>, file: File) {
  const explorer = await openExplorer(view);
  await waitForPersonalBootstrap();
  uploadExplorerFile(view, explorer, "/", file);
  await waitFor(
    () => {
      expect(
        listProxiedApiRequests().some(
          (request) =>
            request.status === 200 &&
            /\/blobs\/[^/]+\/attachment-bindings$/u.test(request.url),
        ),
      ).toBe(true);
    },
    { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
  );
  await waitForPaneRuntimeToSettle(PANE_LONG_ASYNC_TEST_TIMEOUT_MS);

  const client = engineClientRef.current;
  invariant(client, "The pane engine client was not captured.");
  const listed = await client.dispatch({
    method: "listAllDocuments",
    options: {},
  });
  invariant(listed.kind === "allDocuments", "Expected the document list.");
  const document = listed.result.documents.find(
    (row) => row.title === file.name,
  );
  invariant(document?.documentId, "The uploaded image has no document.");
  return { client, documentId: document.documentId, localId: document.localId };
}

/** The document's attachments as the API lists them to this user. */
async function listServerAttachments(
  documentId: string,
): Promise<ListDocumentAttachmentsResponse> {
  const authorization = listProxiedApiRequests().findLast(
    (request) => request.authorization !== null,
  )?.authorization;
  invariant(authorization, "No signed-in request was recorded.");
  const response = await fetch(
    `${API_BASE_URL}/documents/${documentId}/attachments`,
    { headers: { authorization } },
  );
  expect(response.status).toBe(200);
  return await response.json();
}

/**
 * Serves a removed copy with a broken signature on the first page of the
 * recoverable files, and `lastPage` after it.
 */
function serveForgedRemovedFile(
  forged: ListRecoverableDocumentAttachmentsResponse,
  lastPage: () => Response,
): { readonly pages: () => number } {
  const originalFetch = globalThis.fetch;
  let pages = 0;
  const spy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (...args: Parameters<typeof fetch>) => {
        const [input] = args;
        const url = new URL(input instanceof Request ? input.url : input);
        if (!url.pathname.endsWith("/attachments/recoverable")) {
          return originalFetch(...args);
        }
        pages += 1;
        await new Promise((resolve) =>
          setTimeout(resolve, API_ANSWER_DELAY_MS),
        );
        return url.searchParams.has("afterBindingId")
          ? lastPage()
          : Response.json(forged);
      },
      { preconnect: originalFetch.preconnect },
    ),
  );
  restoreFetch.push(() => spy.mockRestore());
  return { pages: () => pages };
}

// The engine stores the incident during the recovery. The recovery's own
// result names no incident, and brings back no file that would refresh a page.
test.each([
  {
    lastPage: () => Response.json({ attachments: [] }),
    outcome: "finds nothing else",
    recovers: true,
  },
  {
    lastPage: () => Response.json({ error: "unavailable" }, { status: 500 }),
    outcome: "fails afterwards",
    recovers: false,
  },
])(
  "an open Security tab lists a forged removed file when the recovery $outcome",
  async ({ lastPage, recovers }) => {
    useTestApiAppHandlers();
    const view = renderPane({ children: <CaptureEngineClient /> });
    await generateIdentityAndWaitForDb(view);
    await registerAndWaitForUserId(view);
    const file = createTinySvgImageFile();
    const { client, documentId, localId } = await uploadImage(view, file);
    const {
      attachments: [attachment],
    } = await listServerAttachments(documentId);
    invariant(attachment, "The API lists no attachment for the image.");

    openSystemMonitor(view);
    // The pane alert repeats the recovery titles, so read the window alone.
    const monitor = within(
      await view.findByRole("region", { name: "System Monitor" }),
    );
    fireEvent.click(await monitor.findByRole("tab", { name: "Security" }));
    await monitor.findByText(
      "No security incidents",
      {},
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );

    const served = serveForgedRemovedFile(
      {
        attachments: [
          {
            ...attachment,
            detachedAt: DETACHED_AT,
            writeHeader: { ...attachment.writeHeader, signature: "AAAA" },
          },
        ],
      },
      lastPage,
    );
    let recovery: "failed" | Readonly<Record<string, unknown>> | null = null;
    await act(async () => {
      recovery = await runEngineRemoteContainerMutation(client, {
        attachments: [
          {
            byteLength: file.size,
            // Not the content this device holds, so the recovery asks the API.
            contentSha256: "ab".repeat(32),
            mimeType: file.type,
            name: file.name,
            slotId: attachment.slotId,
          },
        ],
        documentId,
        localId,
        operation: "recoverDetachedAttachments",
      }).catch(() => "failed" as const);
    });

    expect<unknown>(recovery).toEqual(
      recovers
        ? { recovered: [], unrecoveredSlotIds: [attachment.slotId] }
        : "failed",
    );
    expect(served.pages()).toBe(2);

    const table = await monitor.findByRole(
      "table",
      { name: "Security incidents" },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );
    expect(within(table).getAllByRole("row")).toHaveLength(2);
    expect(within(table).getByText("recover_detached_attachment")).toBeTruthy();

    view.unmount();
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 2,
);
