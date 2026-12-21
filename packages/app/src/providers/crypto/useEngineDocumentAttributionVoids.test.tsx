import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createMemoryBlobStore,
  type EngineClient,
  type EngineClientCommand,
  type EngineClientCommandResult,
  type Tearleads,
} from "@tearleads/client-sdk";
import type { DocumentEditAttributionResponse } from "@tearleads/validators/response";
import { cleanup, render, waitFor } from "@testing-library/react";
import { type PropsWithChildren, StrictMode, useEffect } from "react";
import { createFakeEngineClient } from "../../../test/helpers/fakeEngineClient";
import * as EngineProvider from "../engine/EngineProvider";
import * as AppHostConfigProvider from "../host/AppHostConfigProvider";
import * as LocalKeyringLockProvider from "../local-keyring/LocalKeyringLockProvider";
import * as LogProvider from "../logging/LogProvider";
import { TearleadsProvider, useTearleads } from "../sdk/TearleadsProvider";
import * as SyncModeProvider from "../sync-mode/SyncModeProvider";
import { useEngineDocumentAttributionVoids } from "./useEngineDocumentAttributionVoids";

const restores: Array<() => void> = [];
const TEST_API_ORIGIN = "https://api.example.test";
const TEST_DOC_ID = "7b0f6f9e-5f0e-4c3e-9c5c-0c1f3f0a0001";
const TEST_USER_ALICE = "11111111-1111-4111-8111-111111111111";
const TEST_USER_FORGER = "22222222-2222-4222-8222-222222222222";
const TEST_FP_ALICE = "a".repeat(64);
const TEST_FP_FORGER = "b".repeat(64);

afterEach(() => {
  cleanup();
  for (const restore of restores.splice(0)) restore();
});

function setupAttributionHarness() {
  const seenPaths: string[] = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    req: Parameters<typeof fetch>[0],
  ) => {
    const url = new URL(
      typeof req === "string"
        ? req
        : req instanceof URL
          ? req.toString()
          : req.url,
    );
    seenPaths.push(url.pathname);
    if (url.pathname === `/documents/${TEST_DOC_ID}/attribution/ranges`) {
      return Response.json({
        attributionRevision: 5,
        documentId: TEST_DOC_ID,
        hasMore: false,
        items: [
          {
            authorityKind: "direct",
            createdAt: "2026-12-21T00:00:00.000Z",
            endCounter: 4,
            peerId: "1",
            signedAt: "2026-12-21T00:00:00.000Z",
            startCounter: 0,
            updateId: "upd-good",
            writerKeyFingerprint: TEST_FP_ALICE,
            writerUserId: TEST_USER_ALICE,
          },
          {
            authorityKind: "direct",
            createdAt: "2026-12-21T00:01:00.000Z",
            endCounter: 9,
            peerId: "1",
            signedAt: "2026-12-21T00:01:00.000Z",
            startCounter: 4,
            updateId: "upd-void",
            writerKeyFingerprint: TEST_FP_FORGER,
            writerUserId: TEST_USER_FORGER,
          },
        ],
        nextCursor: null,
      });
    }
    if (url.pathname === `/documents/${TEST_DOC_ID}/attribution`) {
      return Response.json(
        {
          attributionRevision: 5,
          documentId: TEST_DOC_ID,
          segments: [
            {
              authorityKind: "direct",
              endCounter: 9,
              peerId: "1",
              startCounter: 0,
              writerKeyFingerprint: TEST_FP_FORGER,
              writerUserId: TEST_USER_FORGER,
            },
          ],
          truncated: false,
        },
        {
          headers: {
            "Cache-Control": "private, no-cache",
            ETag: 'W/"test-attribution"',
          },
        },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch);
  restores.push(() => fetchSpy.mockRestore());

  const dispatched: EngineClientCommand[] = [];
  const client: EngineClient = createFakeEngineClient({
    async dispatch(command): Promise<EngineClientCommandResult> {
      dispatched.push(command);
      if (command.method === "listDocumentFinalVoidUpdateIds") {
        return {
          kind: "documentFinalVoidUpdateIds",
          updateIds: ["upd-void"],
        };
      }
      throw new Error(`unexpected command: ${command.method}`);
    },
  }).client;

  const spies = [
    spyOn(AppHostConfigProvider, "useAppHostConfig").mockReturnValue({
      apiBaseUrl: TEST_API_ORIGIN,
      createBlobStore: () => createMemoryBlobStore(),
      localIdentityNamespace: "test-ns",
    } as unknown as ReturnType<typeof AppHostConfigProvider.useAppHostConfig>),
    spyOn(LocalKeyringLockProvider, "useLocalKeyringLock").mockReturnValue({
      createLocalKeyring: () => {
        throw new Error("unused");
      },
      isLocked: false,
    } as unknown as ReturnType<
      typeof LocalKeyringLockProvider.useLocalKeyringLock
    >),
    spyOn(LogProvider, "useLog").mockReturnValue({
      log: () => undefined,
      logError: () => undefined,
    }),
    spyOn(SyncModeProvider, "useSyncMode").mockReturnValue({
      setSyncEnabled: () => undefined,
      syncEnabled: true,
    } as unknown as ReturnType<typeof SyncModeProvider.useSyncMode>),
    spyOn(EngineProvider, "useOptionalEngineHost").mockReturnValue(null),
  ];
  restores.push(...spies.map((spy) => () => spy.mockRestore()));

  return { client, dispatched, seenPaths };
}

test("useEngineDocumentAttributionVoids registers before descendant useEffects and fails closed when unavailable", async () => {
  const { client, dispatched, seenPaths } = setupAttributionHarness();

  let captured: Tearleads | null = null;
  const childResults: Array<DocumentEditAttributionResponse | null> = [];

  function Parent({
    active,
    children,
  }: PropsWithChildren<{ readonly active: EngineClient | null }>) {
    captured = useTearleads();
    useEngineDocumentAttributionVoids(active);
    return <>{children}</>;
  }

  function DescendantReader({ ready }: { readonly ready: boolean }) {
    const tearleads = useTearleads();
    useEffect(() => {
      if (!ready) return;
      tearleads.session.setContext({
        authToken: "tok-1",
        defaultOrganizationId: "org-1",
        isAuthenticated: true,
        organizationId: "org-1",
        userId: TEST_USER_ALICE,
      });
      void tearleads.containerContents
        .loadDocumentEditAttribution(TEST_DOC_ID)
        .then((res) => {
          childResults.push(res);
        });
    }, [ready, tearleads]);
    return null;
  }

  // Under StrictMode, descendant useEffect runs on the same commit where
  // Parent mounts with a ready client; layout registration guarantees it never
  // observes an unregistered loader or hits the unfiltered compact endpoint.
  const view = render(
    <StrictMode>
      <TearleadsProvider>
        <Parent active={client}>
          <DescendantReader ready />
        </Parent>
      </TearleadsProvider>
    </StrictMode>,
  );

  await waitFor(() => {
    expect(childResults.length).toBeGreaterThanOrEqual(1);
  });
  for (const compact of childResults) {
    expect(compact?.segments).toEqual([
      {
        authorityKind: "direct",
        endCounter: 4,
        peerId: "1",
        startCounter: 0,
        writerKeyFingerprint: TEST_FP_ALICE,
        writerUserId: TEST_USER_ALICE,
      },
    ]);
  }
  expect(
    seenPaths.every(
      (path) => path === `/documents/${TEST_DOC_ID}/attribution/ranges`,
    ),
  ).toBe(true);

  if (!captured) throw new Error("Expected Tearleads context");
  const tearleads: Tearleads = captured;
  const page = await tearleads.containerContents.loadDocumentAttributionRanges({
    cursor: null,
    documentId: TEST_DOC_ID,
    limit: 100,
  });
  expect(page.items.map((item) => item.updateId)).toEqual(["upd-good"]);
  expect(page.voidUpdateIds).toEqual(["upd-void"]);
  expect(
    dispatched.filter((c) => c.method === "listDocumentFinalVoidUpdateIds")
      .length,
  ).toBeGreaterThanOrEqual(2);

  // When the active engine becomes unavailable (null), attribution fails closed
  // with zero HTTP requests instead of serving unfiltered server attribution.
  const pathsBeforeUnavailable = seenPaths.length;
  view.rerender(
    <StrictMode>
      <TearleadsProvider>
        <Parent active={null}>
          <DescendantReader ready={false} />
        </Parent>
      </TearleadsProvider>
    </StrictMode>,
  );
  expect(
    await tearleads.containerContents.loadDocumentEditAttribution(TEST_DOC_ID),
  ).toBeNull();
  await expect(
    tearleads.containerContents.loadDocumentAttributionRanges({
      cursor: null,
      documentId: TEST_DOC_ID,
      limit: 100,
    }),
  ).rejects.toThrow("local void verdicts are unavailable");
  expect(seenPaths.length).toBe(pathsBeforeUnavailable);
});
