import { expect } from "bun:test";
import { HttpResponse, http } from "msw";
import { createDocumentWriterProjectionResponse } from "../../../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  createDeferred,
  server,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import {
  createRenewingApiClient,
  scopeRetirements,
  stubExpiringProjectionPost,
} from "../../../test/helpers/scopeRetirementTestHelpers";
import {
  onSessionWrite,
  sendSessionWrite,
  sessionWriteAnswer,
} from "../../../test/helpers/sessionWrite";
import { encodeSingleDocumentProjectionBatch } from "../../../test/helpers/writerProjectionWireTestHelpers";
import { ApiClient } from "../../ApiClient";
import { ApiRequestMetrics } from "../../apiRequestMetrics";
import type { ApiNetworkError } from "../../networkFailure";

const projectionPath = `${apiBaseUrl}/documents/writer-projections/query`;

testApiClient(
  "scoped writer-projection reads share one fetch and its cached result",
  async () => {
    const projection = createDocumentWriterProjectionResponse();
    const release = createDeferred<void>();
    let gets = 0;
    server.use(
      http.post(projectionPath, async () => {
        gets += 1;
        await release.promise;
        return HttpResponse.json(
          encodeSingleDocumentProjectionBatch(projection),
        );
      }),
    );
    const client = new ApiClient(apiBaseUrl);
    client.setAuthToken("identity-a");
    const scoped = { stillCurrent: () => true, reportErrors: false };
    const first = client.getDocumentWriterProjectionResult(
      projection.documentId,
      scoped,
    );
    const second = client.getDocumentWriterProjectionResult(
      projection.documentId,
      scoped,
    );
    release.resolve();
    expect(await first).toEqual({ ok: true, data: projection });
    expect(await second).toEqual({ ok: true, data: projection });
    expect(
      await client.getDocumentWriterProjectionResult(
        projection.documentId,
        scoped,
      ),
    ).toEqual({ ok: true, data: projection });
    expect(gets).toBe(1);
  },
);

for (const [name, retire] of Object.entries(scopeRetirements)) {
  testApiClient(
    `a shared writer-projection read stops at a 401 once every caller retired (${name})`,
    async () => {
      const stub = stubExpiringProjectionPost(projectionPath);
      const { client, renewals } = createRenewingApiClient();
      const scope = { current: true };
      const options = {
        reportErrors: false,
        stillCurrent: () => scope.current,
      };
      const first = client.getDocumentWriterProjectionResult(
        "document-1",
        options,
      );
      const second = client.getDocumentWriterProjectionResult(
        "document-1",
        options,
      );
      await stub.entered;
      retire(scope, client);
      stub.release();
      expect(await first).toMatchObject({ ok: false, kind: "cancelled" });
      expect(await second).toMatchObject({ ok: false, kind: "cancelled" });
      expect(renewals.count).toBe(0);
      expect(stub.getCount()).toBe(1);
    },
  );
}

function startExpiringDocumentProjectionRead() {
  const projection = createDocumentWriterProjectionResponse();
  const stub = stubExpiringProjectionPost(projectionPath, () =>
    HttpResponse.json(encodeSingleDocumentProjectionBatch(projection)),
  );
  const { client, renewals } = createRenewingApiClient();
  const scope = { current: true };
  const scoped = client.getDocumentWriterProjectionResult(
    projection.documentId,
    { reportErrors: false, stillCurrent: () => scope.current },
  );
  return { client, projection, renewals, scope, scoped, stub };
}

async function settleRetiredSharedProjectionRead(input: {
  readonly expectedRenewals: number;
  readonly projection: ReturnType<
    typeof createDocumentWriterProjectionResponse
  >;
  readonly renewals: { readonly count: number };
  readonly retiredRead: Promise<unknown>;
  readonly stub: ReturnType<typeof stubExpiringProjectionPost>;
  readonly survivingRead: Promise<unknown>;
}) {
  input.stub.release();
  expect(await input.retiredRead).toMatchObject({
    ok: false,
    kind: "cancelled",
  });
  expect(await input.survivingRead).toEqual({
    ok: true,
    data: input.projection,
  });
  expect(input.renewals.count).toBe(input.expectedRenewals);
  expect(input.stub.getCount()).toBe(2);
}

testApiClient(
  "an unscoped caller keeps a shared writer-projection read alive",
  async () => {
    const { client, projection, renewals, scope, scoped, stub } =
      startExpiringDocumentProjectionRead();
    const unscoped = client.getDocumentWriterProjectionResult(
      projection.documentId,
      { reportErrors: false },
    );
    await stub.entered;
    scope.current = false;
    await settleRetiredSharedProjectionRead({
      expectedRenewals: 1,
      projection,
      renewals,
      retiredRead: scoped,
      stub,
      survivingRead: unscoped,
    });
  },
);

testApiClient(
  "a current caller never joins a read whose callers all retired",
  async () => {
    const { client, projection, renewals, scope, scoped, stub } =
      startExpiringDocumentProjectionRead();
    await stub.entered;
    scope.current = false;
    const second = client.getDocumentWriterProjectionResult(
      projection.documentId,
      { reportErrors: false, stillCurrent: () => true },
    );
    await settleRetiredSharedProjectionRead({
      expectedRenewals: 0,
      projection,
      renewals,
      retiredRead: scoped,
      stub,
      survivingRead: second,
    });
  },
);

testApiClient(
  "a reachability probe that outlives its request publishes no diagnostics",
  async () => {
    server.use(onSessionWrite(() => HttpResponse.error()));
    const probeStarted = createDeferred<void>();
    const probeRelease = createDeferred<void>();
    const client = new ApiClient(apiBaseUrl, {
      getIdentity: () => null,
      metrics: new ApiRequestMetrics(),
      networkFailureProbe: async () => {
        probeStarted.resolve();
        await probeRelease.promise;
        return "reachable";
      },
    });
    client.setAuthToken("identity-a");
    const failures: ApiNetworkError[] = [];
    const errors: string[] = [];
    client.setOnError((message) => errors.push(message));
    client.setOnNetworkFailure((failure) => failures.push(failure));
    const scope = { current: true };
    const pending = sendSessionWrite(client, {
      stillCurrent: () => scope.current,
    });
    await probeStarted.promise;
    scope.current = false;
    probeRelease.resolve();
    expect(await pending).toMatchObject({ ok: false, kind: "cancelled" });
    expect(failures).toEqual([]);
    expect(errors).toEqual([]);
  },
);

testApiClient(
  "a write answered after its caller retired is a cancellation, not a success",
  async () => {
    const scope = { current: true };
    let writes = 0;
    server.use(
      onSessionWrite(() => {
        writes += 1;
        scope.current = false;
        return sessionWriteAnswer();
      }),
    );
    const { client, renewals } = createRenewingApiClient();
    // The server committed, but only a current caller may act on it; a
    // retired workflow leaves its intent queued for a current pass.
    expect(
      await sendSessionWrite(client, {
        stillCurrent: () => scope.current,
      }),
    ).toMatchObject({ ok: false, kind: "cancelled" });
    expect(writes).toBe(1);
    expect(renewals.count).toBe(0);
  },
);
