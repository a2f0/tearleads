import { afterEach, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
} from "@testing-library/react";
import { DocumentRowHost } from "../../../test/helpers/documentRowHost";
import { bootRealEngineAppRuntime } from "../../../test/helpers/engine/rustEngineStoreTestHarness";
import { writersInAttribution } from "../../../test/helpers/rowWriters";
import {
  type AppDocumentContextValue,
  DocumentsProvider,
  useDocument,
} from "../../stores/documents/DocumentsProvider";
import { Weight } from "./Weight";

const LOCAL_ID = "weight-writers";
const ROOT_ID = "22222222-2222-4222-8222-222222222222";

afterEach(cleanup);

/** A weight log on the real engine, open for user-alice. */
async function openWeightLog(documentId: string | null) {
  const captured: { document: AppDocumentContextValue | null } = {
    document: null,
  };
  function Probe() {
    captured.document = useDocument();
    return null;
  }
  const booted = await bootRealEngineAppRuntime({
    children: (
      <DocumentsProvider
        containerId={ROOT_ID}
        documentId={documentId}
        initialDocumentKind="weight"
        localId={LOCAL_ID}
      >
        <DocumentRowHost>
          <Probe />
          <Weight />
        </DocumentRowHost>
      </DocumentsProvider>
    ),
    rootContainerId: ROOT_ID,
    runtimePeerSeed: "weight-writers-peer",
  });
  await act(async () => {
    booted.tearleads.session.setContext({
      authToken: null,
      containerId: ROOT_ID,
      defaultOrganizationId: booted.organizationId,
      isAuthenticated: false,
      organizationId: booted.organizationId,
      userId: "user-alice",
    });
  });
  await waitFor(() => expect(captured.document?.canWrite).toBe(true), {
    timeout: 10_000,
  });
  return {
    captured,
    close: booted.unmount,
    addWeight: (weight: string) =>
      act(async () => {
        expect(await captured.document?.addRow({ weight })).toBeString();
      }),
    /** Any writer of the document can put any name into a row like this. */
    addWeightInTheNameOf: (userId: string, weight: string) =>
      act(async () => {
        await booted.client.dispatch({
          method: "applyDocumentSessionEdit",
          params: {
            edit: {
              fields: { weight },
              kind: "upsertRow",
              replaceAllFields: true,
              rowId: `row-of-${userId}`,
              userId,
            },
            localId: LOCAL_ID,
          },
        });
      }),
  };
}

/** What the attribution of an entry says after the times: created, updated. */
async function shownWriters(entry: string) {
  fireEvent.click(
    await screen.findByRole("button", { name: `${entry} actions` }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Attribution" }));
  const shown = writersInAttribution(
    screen.getByRole("region", { name: entry }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Back to Document" }));
  return shown;
}

test("an unsent weight log names only the reader's own entries", async () => {
  const log = await openWeightLog(null);
  try {
    await log.addWeightInTheNameOf("user-bob", "180");
    await log.addWeight("181");
    expect(log.captured.document?.rows.map((row) => row.updatedBy)).toEqual([
      "user-bob",
      "user-alice",
    ]);
    expect(await shownWriters("Entry 1")).toEqual(["", ""]);
    expect(await shownWriters("Entry 2")).toEqual([" by you", " by you"]);
  } finally {
    log.close();
  }
}, 30_000);

test("a sent weight log names nobody for the entries that wait to be sent", async () => {
  const log = await openWeightLog("remote-weight-writers");
  try {
    await log.addWeightInTheNameOf("user-alice", "180");
    await log.addWeight("181");
    expect(log.captured.document?.serverCopy).toMatchObject({
      documentId: "remote-weight-writers",
      status: "unsettled",
    });
    expect(await shownWriters("Entry 1")).toEqual(["", ""]);
    expect(await shownWriters("Entry 2")).toEqual(["", ""]);
  } finally {
    log.close();
  }
}, 30_000);
