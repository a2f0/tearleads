import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createEngineRuntimeShell,
  createMemoryBlobStore,
} from "@tearleads/client-sdk";
import { cleanup, render } from "@testing-library/react";
import * as SdkProvider from "../../providers/sdk/TearleadsProvider";
import { DocumentsProvider } from "./DocumentsProvider";

afterEach(cleanup);

test("opening a document, a new connection, and a new sign-in check its held files", () => {
  const client = createEngineRuntimeShell({
    blobStore: createMemoryBlobStore(),
  });
  client.network.setOnline(false);
  const sdk = spyOn(SdkProvider, "useTearleads").mockReturnValue(client);
  const input = client.runtime.input();
  const offline = {
    ...input,
    auth: { ...input.auth, authToken: null },
    infra: { ...input.infra, dbId: null },
  };
  const runtime = spyOn(SdkProvider, "useTearleadsRuntime").mockReturnValue(
    offline,
  );
  const store = client.documents.open({
    documentId: "remote-note",
    localId: "held-note",
  });
  const check = spyOn(store, "checkHeldAttachments");
  const sync = spyOn(store, "requestSync").mockImplementation(() => {});
  const resolve = spyOn(client.documents, "open").mockReturnValue(store);
  const open = () => (
    <DocumentsProvider localId="held-note" documentId="remote-note">
      <p>note</p>
    </DocumentsProvider>
  );
  try {
    const view = render(open());
    view.rerender(open());
    // First access, not every render: the store checks each copy once.
    expect(check).toHaveBeenCalledTimes(1);

    // A lost file can only be fetched while online. The provider hands its
    // note a runtime of its own whenever the app has a new snapshot.
    client.network.setOnline(true);
    runtime.mockReturnValue({ ...offline });
    view.rerender(open());
    expect(check).toHaveBeenCalledTimes(2);

    const setSession = (isAuthenticated: boolean, authToken: string | null) => {
      client.session.setContext({
        authToken,
        containerId: "folder",
        defaultOrganizationId: "organization",
        isAuthenticated,
        isRoot: false,
        organizationId: "organization",
        userId: "user",
      });
      runtime.mockReturnValue({ ...offline });
      view.rerender(open());
    };
    // After a reload the user is known, but not signed in yet.
    setSession(false, null);
    const { domainScope } = client.runtime.input().state;
    expect(check).toHaveBeenCalledTimes(2);

    setSession(true, "first");
    expect(client.runtime.input().state.domainScope).toBe(domainScope);
    expect(check).toHaveBeenCalledTimes(3);

    // The same user signs in once more.
    setSession(true, "second");
    expect(client.runtime.input().state.domainScope).not.toBe(domainScope);
    expect(check).toHaveBeenCalledTimes(4);
  } finally {
    resolve.mockRestore();
    check.mockRestore();
    sync.mockRestore();
    runtime.mockRestore();
    sdk.mockRestore();
  }
});
