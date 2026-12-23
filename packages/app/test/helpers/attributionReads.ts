import { spyOn } from "bun:test";
import {
  createDomainScope,
  type DocumentRow,
  type Tearleads,
} from "@tearleads/client-sdk";
import { bytesToBase64 } from "@tearleads/encoding";
import type { DocumentEditAttributionResponse } from "@tearleads/validators/response";
import { act } from "@testing-library/react";
import * as Runtime from "../../src/providers/sdk/TearleadsProvider";

type AttributionResponse = DocumentEditAttributionResponse | null;

/**
 * A signed-in reader whose SDK reads attribution through `containerContents`.
 * `mock.restore()` ends it.
 */
export function mockAttributionRuntime(containerContents: object) {
  const runtime = {
    auth: {
      authToken: "test-session",
      isAuthenticated: true,
      organizationId: "org-1",
      userId: "reader-1",
    },
    crypto: { signingFingerprint: "reader-fp-1" },
    infra: { dbId: "db-1" as string | null, dbStatus: "ready" as string },
    state: { online: true, domainScope: createDomainScope() },
  };
  const sdkSpy = spyOn(Runtime, "useTearleads").mockReturnValue({
    containerContents,
  } as unknown as Tearleads);
  spyOn(Runtime, "useTearleadsRuntime").mockImplementation(
    () => runtime as unknown as Runtime.RuntimeSnapshot,
  );
  return {
    replaceClient: () => {
      sdkSpy.mockReturnValue({
        containerContents: { ...containerContents },
      } as unknown as Tearleads);
    },
    runtime,
  };
}

/** One row for each peer, which wrote all of it. */
export function rowsWrittenBy(...peers: string[]): DocumentRow[] {
  return peers.map((peer) => ({
    createdAt: "",
    createdBy: "",
    createdByPeer: peer,
    fieldEditors: {},
    fields: {},
    id: `row-${peer}`,
    updatedAt: "",
    updatedBy: "",
    updatedByPeer: peer,
  }));
}

/**
 * The text of a version, by how many operations of each peer it holds. Small
 * numbers only. The order of the peers shows in the text, not in the version.
 */
export function versionOf(
  ...counters: ReadonlyArray<readonly [peer: string, count: number]>
): string {
  return bytesToBase64(
    Uint8Array.from([
      counters.length,
      ...counters.flatMap(([peer, count]) => [Number(peer), count * 2]),
    ]),
  );
}

/** A complete response in which peer 7 has one signed uploader. */
export function attributionResponse(documentId: string, writerUserId: string) {
  return {
    attributionRevision: 1,
    documentId,
    segments: [
      {
        authorityKind: "direct" as const,
        peerId: "7",
        startCounter: 0,
        endCounter: 5,
        writerUserId,
        writerKeyFingerprint: `fp-${writerUserId}`,
      },
    ],
  };
}

/** The same reader, with every read of the compact attribution held open. */
export function holdAttributionReads() {
  const requests: Array<{
    documentId: string;
    resolve: (value: AttributionResponse) => void;
    reject: (reason: Error) => void;
  }> = [];
  let load = (documentId: string) => {
    const pending = Promise.withResolvers<AttributionResponse>();
    requests.push({ documentId, ...pending });
    return pending.promise;
  };
  const mocked = mockAttributionRuntime({
    loadDocumentEditAttribution: (documentId: string) => load(documentId),
  });
  function request(index: number) {
    const found = requests[index];
    if (!found) throw new Error(`Missing request ${index}`);
    return found;
  }
  return {
    ...mocked,
    /** Settles every read from now on by itself. */
    answerWith: (answer: typeof load) => {
      load = answer;
    },
    complete: (index: number, value: AttributionResponse) =>
      act(async () => request(index).resolve(value)),
    fail: (index: number) =>
      act(async () => request(index).reject(new Error("unavailable"))),
    requests,
  };
}
