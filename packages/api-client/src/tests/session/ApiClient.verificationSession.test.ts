import { expect, mock, spyOn } from "bun:test";
import {
  documentSyncOperation,
  listContainerDocumentLanesOperation,
  listContainerParentLanesOperation,
  verifyOperation,
} from "@tearleads/validators/operation";
import { MAX_DOCUMENT_SYNC_RESPONSE_PAGE_BYTES } from "@tearleads/validators/util";
import { createDocumentSyncRequest } from "../../../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import { ApiClient } from "../../ApiClient";
import { ApiRequestMetrics } from "../../apiRequestMetrics";
import {
  boundedMetadata,
  createSessionMetadataReader,
} from "../../boundedMetadataResponse";

for (const page of [
  "document sync",
  "folder discovery",
  "document discovery",
] as const)
  testApiClient(
    `verification cancels an oversized ${page} page before decoding`,
    async () => {
      const cancel = mock(() => {});
      const chunk = new Uint8Array(1024 * 1024);
      let supplied = 0;
      const network = spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          new ReadableStream(
            {
              pull(controller) {
                supplied += chunk.length;
                if (
                  supplied >
                  MAX_DOCUMENT_SYNC_RESPONSE_PAGE_BYTES + chunk.length
                )
                  controller.close();
                else controller.enqueue(chunk);
              },
              cancel,
            },
            { highWaterMark: 0 },
          ),
          { headers: { "Content-Type": "application/json" } },
        ),
      );
      try {
        const client = new ApiClient(apiBaseUrl, {
          metrics: new ApiRequestMetrics(),
          getIdentity: () => null,
          streamingDownloads: true,
          verificationDeadline: new AbortController().signal,
        });
        expect(
          await (page === "document sync"
            ? client.syncDocument("document-1", createDocumentSyncRequest())
            : page === "folder discovery"
              ? client.listContainerParentLanes({
                  lanes: [{ laneId: "root", parentId: null, watermark: null }],
                })
              : client.listContainerDocumentLanes({
                  lanes: [
                    {
                      laneId: "root",
                      containerId: "container-1",
                      watermark: null,
                    },
                  ],
                })),
        ).toBeNull();
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(supplied).toBe(
          MAX_DOCUMENT_SYNC_RESPONSE_PAGE_BYTES + chunk.length,
        );
      } finally {
        network.mockRestore();
      }
    },
  );

testApiClient(
  "stopping seed work allows logout while refusing new document writes",
  async () => {
    const stop = new AbortController();
    const client = new ApiClient(apiBaseUrl, {
      metrics: new ApiRequestMetrics(),
      getIdentity: () => null,
      requestSignal: stop.signal,
    });
    const answer = Promise.withResolvers<Response>();
    const network = spyOn(globalThis, "fetch").mockReturnValue(answer.promise);
    try {
      stop.abort();
      const logout = client.logout();
      expect(
        await client.syncDocument("document-1", createDocumentSyncRequest()),
      ).toBeNull();
      expect(network).toHaveBeenCalledTimes(1);
      answer.resolve(Response.json({ message: "ok" }));
      expect(await logout).toEqual({ message: "ok" });
    } finally {
      answer.resolve(Response.json({ message: "ok" }));
      network.mockRestore();
    }
  },
);

testApiClient(
  "a verifier shares its discovery byte budget across folder and document pages",
  async () => {
    const read = createSessionMetadataReader(true, 10);
    const options = { [boundedMetadata]: "verification-page" as const };
    expect(
      await read(
        new Response("123456"),
        options,
        listContainerParentLanesOperation,
      ).text(),
    ).toBe("123456");
    await expect(
      read(
        new Response("78901"),
        options,
        listContainerDocumentLanesOperation,
      ).text(),
    ).rejects.toThrow("exceeds its size limit");
  },
);

testApiClient(
  "logout still runs after verifier expiry and cancels an oversized reply",
  async () => {
    const deadline = new AbortController();
    const client = new ApiClient(apiBaseUrl, {
      metrics: new ApiRequestMetrics(),
      getIdentity: () => null,
      streamingDownloads: true,
      verificationDeadline: deadline.signal,
    });
    deadline.abort();
    const cancel = mock(() => {});
    const network = spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(new Uint8Array(128 * 1024));
          },
          cancel,
        }),
      ),
    );
    try {
      expect(await client.logout()).toBeNull();
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      network.mockRestore();
    }
  },
);

function readBoundedSessionResponse(
  read: ReturnType<typeof createSessionMetadataReader>,
  body: BodyInit,
  limit: "all" | "document-sync" | "verification-page",
  operation: Parameters<
    ReturnType<typeof createSessionMetadataReader>
  >[2] = documentSyncOperation,
) {
  return read(new Response(body), { [boundedMetadata]: limit }, operation);
}

testApiClient(
  "a verifier bounds document history across continuation pages",
  async () => {
    const read = createSessionMetadataReader(true, 10);
    expect(
      await readBoundedSessionResponse(read, "123456", "document-sync").text(),
    ).toBe("123456");
    await expect(
      readBoundedSessionResponse(read, "78901", "document-sync").text(),
    ).rejects.toThrow("exceeds its size limit");
  },
);

testApiClient(
  "an exhausted data budget preserves the bounded sign-in response",
  async () => {
    const read = createSessionMetadataReader(true, 1);
    await expect(
      readBoundedSessionResponse(read, "[]", "document-sync").text(),
    ).rejects.toThrow("exceeds its size limit");
    const signInText = await readBoundedSessionResponse(
      read,
      "token response",
      "all",
      verifyOperation,
    ).text();
    expect(signInText).toBe("token response");
  },
);

testApiClient(
  "a rejected first metadata chunk counts against the verifier session budget",
  async () => {
    const read = createSessionMetadataReader(true, 100_000);
    for (const byteLength of [80_000, 25_000]) {
      await expect(
        readBoundedSessionResponse(
          read,
          new Uint8Array(byteLength),
          "all",
        ).arrayBuffer(),
      ).rejects.toThrow("exceeds its size limit");
    }
  },
);

testApiClient(
  "an exhausted session rejects the next response before pulling its body",
  async () => {
    const read = createSessionMetadataReader(true, 2);
    expect(await readBoundedSessionResponse(read, "[]", "all").text()).toBe(
      "[]",
    );
    const cancel = mock(() => {});
    const pull = mock(
      (controller: ReadableStreamDefaultController<Uint8Array>) =>
        controller.enqueue(new Uint8Array(3)),
    );
    await expect(
      readBoundedSessionResponse(
        read,
        new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 }),
        "all",
      ).text(),
    ).rejects.toThrow("exceeds its size limit");
    expect(pull).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
  },
);
