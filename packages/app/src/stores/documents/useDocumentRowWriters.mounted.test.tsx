import { afterEach, expect, mock, test } from "bun:test";
import { createDomainScope } from "@tearleads/client-sdk";
import { cleanup, renderHook } from "@testing-library/react";
import { type ComponentType, type PropsWithChildren, StrictMode } from "react";
import {
  attributionResponse,
  holdAttributionReads,
  rowsWrittenBy,
} from "../../../test/helpers/attributionReads";
import {
  provenWriter,
  UNKNOWN_WRITER,
  UNPROVEN_WRITER,
} from "../../../test/helpers/rowWriters";
import { serverCopyOf } from "./serverCopy";
import * as RowWriters from "./useDocumentRowWriters";

afterEach(() => {
  cleanup();
  mock.restore();
});

const isUnknown = (writer: RowWriters.RowWriter) => writer.status === "unknown";

function setup() {
  const input = {
    currentAuthorId: "reader-1",
    documentId: "doc-1" as string | null,
    enabled: true,
    hasPendingLocalWrites: false as boolean | undefined,
    rows: rowsWrittenBy("7"),
    syncing: false,
  };
  const renders: Array<RowWriters.RowWriter> = [];
  function mount(wrapper?: ComponentType<PropsWithChildren>) {
    return renderHook(
      (props) => {
        const resolve = RowWriters.useRowWritersForDocument({
          ...props,
          serverCopy: serverCopyOf(props),
        });
        renders.push(resolve("7"));
        return resolve;
      },
      { initialProps: input, wrapper },
    );
  }
  return { ...holdAttributionReads(), input, mount, renders };
}

test("resolves supplied document attribution without a DocumentProvider", async () => {
  expect(typeof RowWriters.useRowWritersForDocument).toBe("function");
  const fixture = setup();
  const view = fixture.mount();
  expect(view.result.current("7")).toEqual(UNKNOWN_WRITER);
  expect(fixture.requests.map(({ documentId }) => documentId)).toEqual([
    "doc-1",
  ]);
  await fixture.complete(0, attributionResponse("doc-1", "writer-1"));
  expect(view.result.current("7")).toEqual(provenWriter("writer-1"));
});

test("a document switch clears attribution in the first render", async () => {
  const fixture = setup();
  const view = fixture.mount();
  await fixture.complete(0, attributionResponse("doc-1", "writer-1"));
  fixture.renders.length = 0;
  view.rerender({ ...fixture.input, documentId: "doc-2" });
  expect(fixture.renders.length).toBeGreaterThan(0);
  expect(fixture.renders.every(isUnknown)).toBe(true);
  expect(fixture.requests.map(({ documentId }) => documentId)).toEqual([
    "doc-1",
    "doc-2",
  ]);
  await fixture.complete(1, attributionResponse("doc-2", "writer-2"));
  expect(view.result.current("7")).toEqual(provenWriter("writer-2"));
});

test("refuses a response for a different document", async () => {
  const fixture = setup();
  const view = fixture.mount();
  await fixture.complete(
    0,
    attributionResponse("other-document", "wrong-writer"),
  );
  expect(view.result.current("7")).toEqual(UNKNOWN_WRITER);
});

test("a replacement client never starts an old document request", async () => {
  const fixture = setup();
  const view = fixture.mount();
  fixture.replaceClient();
  view.rerender({ ...fixture.input, documentId: "doc-2" });
  expect(fixture.requests.map(({ documentId }) => documentId)).toEqual([
    "doc-1",
    "doc-2",
  ]);
  await fixture.complete(1, attributionResponse("doc-2", "writer-2"));
  await fixture.complete(0, attributionResponse("doc-1", "stale-writer"));
  expect(view.result.current("7")).toEqual(provenWriter("writer-2"));
});

test("a row's own name counts only for the reader of an unsent document", () => {
  const fixture = setup();
  const view = fixture.mount();
  expect(view.result.current("7", "reader-1")).toEqual(UNKNOWN_WRITER);
  // An id that the caller does not know yet does not say that there is none.
  view.rerender({
    ...fixture.input,
    documentId: null,
    hasPendingLocalWrites: undefined,
  });
  expect(view.result.current("7", "reader-1")).toEqual(UNKNOWN_WRITER);
  view.rerender({ ...fixture.input, documentId: null });
  expect(view.result.current("7", "reader-1")).toEqual(
    provenWriter("reader-1"),
  );
  expect(view.result.current("7", "writer-1")).toEqual(UNKNOWN_WRITER);
});

test.each(["account", "organization", "signer", "session", "domain"] as const)(
  "a %s switch clears attribution before effects and refetches the same document",
  async (scope) => {
    const fixture = setup();
    const view = fixture.mount();
    await fixture.complete(0, attributionResponse("doc-1", "writer-1"));
    switch (scope) {
      case "account":
        fixture.runtime.auth.userId = "reader-2";
        break;
      case "organization":
        fixture.runtime.auth.organizationId = "org-2";
        break;
      case "signer":
        fixture.runtime.crypto.signingFingerprint = "reader-fp-2";
        break;
      case "session":
        fixture.runtime.auth.authToken = "test-session-2";
        break;
      case "domain":
        fixture.runtime.state.domainScope = createDomainScope();
        break;
    }
    fixture.renders.length = 0;
    view.rerender({ ...fixture.input });
    expect(fixture.renders.length).toBeGreaterThan(0);
    expect(fixture.renders.every(isUnknown)).toBe(true);
    expect(fixture.requests.map(({ documentId }) => documentId)).toEqual([
      "doc-1",
      "doc-1",
    ]);
    await fixture.complete(1, attributionResponse("doc-1", "writer-2"));
    expect(view.result.current("7")).toEqual(provenWriter("writer-2"));
  },
);

test.each(["document", "account", "signer"] as const)(
  "late successes and failures cannot cross an A-B-A %s switch",
  async (scope) => {
    const fixture = setup();
    const view = fixture.mount();
    if (scope === "account") fixture.runtime.auth.userId = "reader-2";
    if (scope === "signer")
      fixture.runtime.crypto.signingFingerprint = "reader-fp-2";
    view.rerender({
      ...fixture.input,
      documentId: scope === "document" ? "doc-2" : "doc-1",
    });
    fixture.runtime.auth.userId = "reader-1";
    fixture.runtime.crypto.signingFingerprint = "reader-fp-1";
    view.rerender({ ...fixture.input });
    expect(fixture.requests).toHaveLength(3);
    await fixture.complete(2, attributionResponse("doc-1", "current-writer"));
    await fixture.complete(0, attributionResponse("doc-1", "stale-writer"));
    await fixture.fail(1);
    expect(view.result.current("7")).toEqual(provenWriter("current-writer"));
  },
);

test.each([
  "disabled",
  "local-only",
  "offline",
  "unauthenticated",
  "db-not-ready",
] as const)(
  "%s attribution stays unknown, clears immediately, and ignores late responses",
  async (reason) => {
    const fixture = setup();
    function setAllowed(allowed: boolean) {
      fixture.input.enabled = reason !== "disabled" || allowed;
      fixture.input.documentId =
        reason === "local-only" && !allowed ? null : "doc-1";
      fixture.runtime.state.online = reason !== "offline" || allowed;
      fixture.runtime.auth.isAuthenticated =
        reason !== "unauthenticated" || allowed;
      fixture.runtime.infra.dbStatus =
        reason === "db-not-ready" && !allowed ? "idle" : "ready";
      fixture.runtime.infra.dbId =
        reason === "db-not-ready" && !allowed ? null : "db-1";
    }
    setAllowed(false);
    const view = fixture.mount();
    expect(fixture.requests).toHaveLength(0);
    expect(view.result.current("7")).toEqual(UNKNOWN_WRITER);
    setAllowed(true);
    view.rerender({ ...fixture.input });
    await fixture.complete(0, attributionResponse("doc-1", "writer-1"));
    expect(view.result.current("7")).toEqual(provenWriter("writer-1"));
    setAllowed(false);
    fixture.renders.length = 0;
    view.rerender({ ...fixture.input });
    expect(fixture.renders.every(isUnknown)).toBe(true);
    expect(fixture.requests).toHaveLength(1);
    setAllowed(true);
    view.rerender({ ...fixture.input });
    expect(fixture.requests).toHaveLength(2);
    setAllowed(false);
    view.rerender({ ...fixture.input });
    await fixture.complete(1, attributionResponse("doc-1", "late-writer"));
    expect(view.result.current("7")).toEqual(UNKNOWN_WRITER);
  },
);

test("refreshes only when a sync completes and ignores the pre-sync response", async () => {
  const fixture = setup();
  const view = fixture.mount();
  view.rerender({ ...fixture.input, syncing: true });
  expect(fixture.requests).toHaveLength(1);
  view.rerender({ ...fixture.input, syncing: false });
  expect(fixture.requests).toHaveLength(2);
  await fixture.complete(1, attributionResponse("doc-1", "synced-writer"));
  await fixture.complete(0, attributionResponse("doc-1", "pre-sync-writer"));
  expect(view.result.current("7")).toEqual(provenWriter("synced-writer"));
  view.rerender({ ...fixture.input });
  expect(fixture.requests).toHaveLength(2);
  view.rerender({ ...fixture.input, syncing: true });
  view.rerender({ ...fixture.input });
  expect(fixture.requests).toHaveLength(3);
  // Peer-level row writers stay fail-closed while the post-sync refresh is in
  // flight so newly synced ops on a reused peer id cannot show a stale writer.
  expect(view.result.current("7")).toEqual(UNKNOWN_WRITER);
  await fixture.complete(2, attributionResponse("doc-1", "next-sync-writer"));
  expect(view.result.current("7")).toEqual(provenWriter("next-sync-writer"));
});

test.each(["truncated", "ambiguous", "null", "rejected"] as const)(
  "a %s refresh discards previously resolved attribution",
  async (reason) => {
    const fixture = setup();
    const view = fixture.mount();
    await fixture.complete(0, attributionResponse("doc-1", "writer-1"));
    view.rerender({ ...fixture.input, syncing: true });
    view.rerender({ ...fixture.input });
    const fresh = attributionResponse("doc-1", "writer-1");
    if (reason === "rejected") {
      await fixture.fail(1);
    } else {
      if (reason === "ambiguous")
        fresh.segments.push(
          ...attributionResponse("doc-1", "writer-2").segments,
        );
      await fixture.complete(
        1,
        reason === "null"
          ? null
          : { ...fresh, truncated: reason === "truncated" },
      );
    }
    // Only a complete read finds that nothing proves the writer.
    expect(view.result.current("7")).toEqual(
      reason === "ambiguous" ? UNPROVEN_WRITER : UNKNOWN_WRITER,
    );
    // A subsequent in-flight sync refresh must not resurrect pre-failure attribution.
    view.rerender({ ...fixture.input, syncing: true });
    view.rerender({ ...fixture.input });
    expect(fixture.requests).toHaveLength(3);
    expect(view.result.current("7")).toEqual(UNKNOWN_WRITER);
  },
);

test("StrictMode and unmount cleanup leave only current attribution visible", async () => {
  const fixture = setup();
  const view = fixture.mount(StrictMode);
  expect(fixture.requests.length).toBeGreaterThan(0);
  const last = fixture.requests.length - 1;
  await fixture.complete(last, attributionResponse("doc-1", "current-writer"));
  for (let index = 0; index < last; index += 1) await fixture.fail(index);
  expect(view.result.current("7")).toEqual(provenWriter("current-writer"));
  view.rerender({ ...fixture.input, documentId: "doc-2" });
  view.unmount();
  const renderCount = fixture.renders.length;
  await fixture.complete(
    fixture.requests.length - 1,
    attributionResponse("doc-2", "unmounted-writer"),
  );
  expect(fixture.renders).toHaveLength(renderCount);
});
