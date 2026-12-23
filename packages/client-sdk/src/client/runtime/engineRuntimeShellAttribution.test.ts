import { describe, expect, test } from "bun:test";
import type { ApiClient } from "@tearleads/api-client";
import type {
  DocumentEditAttributionRangeResponse,
  DocumentEditAttributionResponse,
} from "@tearleads/validators/response";
import {
  loadShellDocumentAttributionRanges,
  loadShellDocumentEditAttribution,
} from "./engineRuntimeShellAttribution";

type DocumentEditAttributionRangesPage = NonNullable<
  Awaited<ReturnType<ApiClient["listDocumentEditAttributionRanges"]>>
>;

function makeRange(
  overrides: Partial<DocumentEditAttributionRangeResponse> & {
    readonly endCounter: number;
    readonly peerId: string;
    readonly startCounter: number;
    readonly updateId: string;
  },
): DocumentEditAttributionRangeResponse {
  return {
    authorityKind: "direct",
    createdAt: "2026-12-21T00:00:00.000Z",
    signedAt: "2026-12-21T00:00:00.000Z",
    writerKeyFingerprint: "fp-alice",
    writerUserId: "user-alice",
    ...overrides,
  };
}

describe("engineRuntimeShellAttribution", () => {
  test("uses compact endpoint without range reads when there are no final voids", async () => {
    const compact: DocumentEditAttributionResponse = {
      attributionRevision: 3,
      documentId: "doc-1",
      segments: [
        {
          authorityKind: "direct",
          endCounter: 5,
          peerId: "1",
          startCounter: 0,
          writerKeyFingerprint: "fp-alice",
          writerUserId: "user-alice",
        },
      ],
      truncated: false,
    };
    let compactCalls = 0;
    let rangeCalls = 0;
    let seenRequestKey: string | undefined;
    const api = {
      async getDocumentEditAttribution(
        _documentId: string,
        requestKey?: string,
      ) {
        compactCalls += 1;
        seenRequestKey = requestKey;
        return compact;
      },
      async listDocumentEditAttributionRanges() {
        rangeCalls += 1;
        return null;
      },
    };

    const result = await loadShellDocumentEditAttribution(
      api,
      "doc-1",
      async () => [],
      "req-key-1",
    );
    expect(result).toEqual(compact);
    expect(compactCalls).toBe(1);
    expect(seenRequestKey).toBe("req-key-1");
    expect(rangeCalls).toBe(0);
  });

  test("filters voided ranges and compacts adjacent same-authority segments across pages", async () => {
    const pages: Record<string, DocumentEditAttributionRangesPage> = {
      first: {
        attributionRevision: 9,
        documentId: "doc-1",
        hasMore: true,
        items: [
          makeRange({
            endCounter: 4,
            peerId: "1",
            startCounter: 0,
            updateId: "upd-good-1",
          }),
          makeRange({
            endCounter: 7,
            peerId: "1",
            startCounter: 4,
            updateId: "upd-good-2",
          }),
          makeRange({
            endCounter: 12,
            peerId: "1",
            startCounter: 7,
            updateId: "upd-void",
            writerKeyFingerprint: "fp-forger",
            writerUserId: "user-forger",
          }),
        ],
        nextCursor: "page-2",
      },
      "page-2": {
        attributionRevision: 9,
        documentId: "doc-1",
        hasMore: false,
        items: [
          makeRange({
            endCounter: 16,
            peerId: "1",
            startCounter: 12,
            updateId: "upd-good-3",
          }),
        ],
        nextCursor: null,
      },
    };
    const seenExpectedRevisions: Array<number | undefined> = [];
    const seenRequestKeys: Array<string | undefined> = [];
    let compactCalls = 0;
    const api = {
      async getDocumentEditAttribution() {
        compactCalls += 1;
        return null;
      },
      async listDocumentEditAttributionRanges(
        _documentId: string,
        opts?: {
          readonly cursor?: string | null;
          readonly expectedRevision?: number;
        },
        requestKey?: string,
      ) {
        seenRequestKeys.push(requestKey);
        seenExpectedRevisions.push(opts?.expectedRevision);
        return pages[opts?.cursor ?? "first"] ?? null;
      },
    };

    const result = await loadShellDocumentEditAttribution(
      api,
      "doc-1",
      async () => ["upd-void"],
      "req-key-1",
    );
    expect(compactCalls).toBe(0);
    expect(seenExpectedRevisions).toEqual([undefined, 9]);
    expect(seenRequestKeys).toEqual(["req-key-1", "req-key-1"]);
    expect(result).toEqual({
      attributionRevision: 9,
      documentId: "doc-1",
      segments: [
        {
          authorityKind: "direct",
          endCounter: 7,
          peerId: "1",
          startCounter: 0,
          writerKeyFingerprint: "fp-alice",
          writerUserId: "user-alice",
        },
        {
          authorityKind: "direct",
          endCounter: 16,
          peerId: "1",
          startCounter: 12,
          writerKeyFingerprint: "fp-alice",
          writerUserId: "user-alice",
        },
      ],
      truncated: false,
    });
  });

  test("drops voided ranges and surfaces voidUpdateIds in loadShellDocumentAttributionRanges", async () => {
    const api = {
      async listDocumentEditAttributionRanges(): Promise<DocumentEditAttributionRangesPage> {
        return {
          attributionRevision: 4,
          documentId: "doc-1",
          hasMore: false,
          items: [
            makeRange({
              endCounter: 3,
              peerId: "1",
              startCounter: 0,
              updateId: "upd-good",
            }),
            makeRange({
              endCounter: 8,
              peerId: "1",
              startCounter: 3,
              updateId: "upd-void",
            }),
          ],
          nextCursor: null,
        };
      },
    };

    const page = await loadShellDocumentAttributionRanges(
      api,
      { cursor: null, documentId: "doc-1", limit: 100 },
      async () => ["upd-void"],
    );
    expect(page.items.map((item) => item.updateId)).toEqual(["upd-good"]);
    expect(page.voidUpdateIds).toEqual(["upd-void"]);
  });

  test("fails closed when a later range page changes attributionRevision or truncates at segment cap", async () => {
    let pageCalls = 0;
    const mismatchApi = {
      async getDocumentEditAttribution() {
        return null;
      },
      async listDocumentEditAttributionRanges(): Promise<DocumentEditAttributionRangesPage> {
        pageCalls += 1;
        return {
          attributionRevision: pageCalls === 1 ? 2 : 3,
          documentId: "doc-1",
          hasMore: pageCalls === 1,
          items: [
            makeRange({
              endCounter: pageCalls,
              peerId: "1",
              startCounter: pageCalls - 1,
              updateId: `upd-${pageCalls}`,
            }),
          ],
          nextCursor: pageCalls === 1 ? "p2" : null,
        };
      },
    };
    expect(
      await loadShellDocumentEditAttribution(mismatchApi, "doc-1", async () => [
        "upd-void",
      ]),
    ).toBeNull();

    // More than 2,000 non-adjacent segments returns truncated: true.
    let capPage = 0;
    const cappedApi = {
      async getDocumentEditAttribution() {
        return null;
      },
      async listDocumentEditAttributionRanges(): Promise<DocumentEditAttributionRangesPage> {
        const start = capPage * 500;
        capPage += 1;
        const items = Array.from({ length: 500 }, (_, i) => {
          const idx = start + i;
          return makeRange({
            endCounter: idx * 2 + 1,
            peerId: "1",
            startCounter: idx * 2,
            updateId: `upd-${idx}`,
          });
        });
        return {
          attributionRevision: 5,
          documentId: "doc-1",
          hasMore: capPage < 6,
          items,
          nextCursor: capPage < 6 ? `p-${capPage}` : null,
        };
      },
    };
    const truncated = await loadShellDocumentEditAttribution(
      cappedApi,
      "doc-1",
      async () => ["upd-void"],
    );
    expect(truncated?.truncated).toBe(true);
    expect(truncated?.segments).toHaveLength(2_000);
  });

  test("fails closed without issuing HTTP requests when the local verdict store is unavailable", async () => {
    let compactCalls = 0;
    let rangeCalls = 0;
    const api = {
      async getDocumentEditAttribution() {
        compactCalls += 1;
        return null;
      },
      async listDocumentEditAttributionRanges() {
        rangeCalls += 1;
        return null;
      },
    };

    expect(
      await loadShellDocumentEditAttribution(api, "doc-1", async () => null),
    ).toBeNull();
    await expect(
      loadShellDocumentAttributionRanges(
        api,
        { cursor: null, documentId: "doc-1", limit: 100 },
        async () => null,
      ),
    ).rejects.toThrow("local void verdicts are unavailable");
    expect(compactCalls).toBe(0);
    expect(rangeCalls).toBe(0);
  });
});
