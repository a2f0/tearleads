import { expect } from "bun:test";
import { HttpResponse, http } from "msw";
import { createContainerWriterProjectionResponse } from "../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  type CapturedHttpCall,
  captureHttpCall,
  createDeferred,
  server,
  testApiClient,
} from "../test/helpers/apiClientTestHarness";
import { encodeSingleContainerProjectionBatch } from "../test/helpers/writerProjectionWireTestHelpers";
import { ApiClient } from "./ApiClient";

testApiClient(
  "concurrent container writer projection result callers share one failing fetch",
  async () => {
    const calls: CapturedHttpCall[] = [];
    const finishFetch = createDeferred<void>();
    server.use(
      http.post(
        `${apiBaseUrl}/containers/writer-projections/query`,
        async ({ request }) => {
          calls.push(await captureHttpCall(request));
          await finishFetch.promise;
          return HttpResponse.json(
            { error: "Payment required" },
            { status: 402, statusText: "Payment Required" },
          );
        },
      ),
    );

    const client = new ApiClient(apiBaseUrl);
    const first = client.getContainerWriterProjectionResult("container-1", {
      reportErrors: false,
    });
    const second = client.getContainerWriterProjectionResult("container-1", {
      reportErrors: false,
    });
    finishFetch.resolve();

    // The burst shares one fetch, failure included, so the request and its
    // side effects (reporting, the 402 billing signal) fire once.
    await expect(first).resolves.toMatchObject({ ok: false, status: 402 });
    await expect(second).resolves.toMatchObject({ ok: false, status: 402 });
    expect(calls).toHaveLength(1);

    // Failures are shared in flight, never cached: a later retry refetches.
    await expect(
      client.getContainerWriterProjectionResult("container-1", {
        reportErrors: false,
      }),
    ).resolves.toMatchObject({ ok: false, status: 402 });
    expect(calls).toHaveLength(2);
  },
);

testApiClient(
  "coalesced result callers apply their own reporting policy",
  async () => {
    const calls: CapturedHttpCall[] = [];
    const finishFetch = createDeferred<void>();
    const reportedErrors: string[] = [];
    server.use(
      http.post(
        `${apiBaseUrl}/containers/writer-projections/query`,
        async ({ request }) => {
          calls.push(await captureHttpCall(request));
          await finishFetch.promise;
          return HttpResponse.json(
            { error: "Payment required" },
            { status: 402, statusText: "Payment Required" },
          );
        },
      ),
    );

    const client = new ApiClient(apiBaseUrl);
    client.setOnError((message) => {
      reportedErrors.push(message);
    });
    const silent = client.getContainerWriterProjectionResult("container-1", {
      reportErrors: false,
    });
    const reporting = client.getContainerWriterProjectionResult("container-1");
    finishFetch.resolve();

    // One shared fetch, but reporting follows each caller's own policy: the
    // default caller reports the failure, the silent caller does not.
    await expect(silent).resolves.toMatchObject({ ok: false, status: 402 });
    await expect(reporting).resolves.toMatchObject({ ok: false, status: 402 });
    expect(calls).toHaveLength(1);
    expect(reportedErrors).toHaveLength(1);
  },
);

testApiClient(
  "plain callers keep their own reporting during a silent result fetch",
  async () => {
    const calls: CapturedHttpCall[] = [];
    const finishFetch = createDeferred<void>();
    const reportedErrors: string[] = [];
    server.use(
      http.post(
        `${apiBaseUrl}/containers/writer-projections/query`,
        async ({ request }) => {
          calls.push(await captureHttpCall(request));
          await finishFetch.promise;
          return HttpResponse.json(
            { error: "Payment required" },
            { status: 402, statusText: "Payment Required" },
          );
        },
      ),
    );

    const client = new ApiClient(apiBaseUrl);
    client.setOnError((message) => {
      reportedErrors.push(message);
    });
    const silentResult = client.getContainerWriterProjectionResult(
      "container-1",
      { reportErrors: false },
    );
    const plain = client.getContainerWriterProjection("container-1");
    finishFetch.resolve();

    // The silent result fetch is never published to the plain cache while in
    // flight, so the plain caller runs (and reports) its own request instead
    // of inheriting silence.
    await expect(silentResult).resolves.toMatchObject({
      ok: false,
      status: 402,
    });
    await expect(plain).resolves.toBeNull();
    expect(calls).toHaveLength(2);
    expect(reportedErrors).toHaveLength(1);
  },
);

testApiClient(
  "request-affecting options bypass the shared projection cache",
  async () => {
    const calls: CapturedHttpCall[] = [];
    const seenHeaders: Array<string | null> = [];
    const projection = createContainerWriterProjectionResponse();
    server.use(
      http.post(
        `${apiBaseUrl}/containers/writer-projections/query`,
        async ({ request }) => {
          calls.push(await captureHttpCall(request));
          seenHeaders.push(request.headers.get("x-caller-specific"));
          return HttpResponse.json(
            encodeSingleContainerProjectionBatch(projection),
          );
        },
      ),
    );

    const client = new ApiClient(apiBaseUrl);
    // Request-affecting options are honored — the header reaches the
    // request — but the caller-specific response is never published to the
    // shared cache, so a later plain read fetches its own.
    await expect(
      client.getContainerWriterProjectionResult("container-1", {
        headers: { "x-caller-specific": "1" },
        reportErrors: false,
      }),
    ).resolves.toEqual({ data: projection, ok: true });
    expect(seenHeaders).toEqual(["1"]);

    await expect(
      client.getContainerWriterProjection("container-1"),
    ).resolves.toEqual(projection);
    expect(calls).toHaveLength(2);
    expect(seenHeaders).toEqual(["1", null]);
  },
);

testApiClient(
  "container writer projection result failures clear the entry so a retry refetches",
  async () => {
    const calls: CapturedHttpCall[] = [];
    const projection = createContainerWriterProjectionResponse();
    let denyFetch = true;
    server.use(
      http.post(
        `${apiBaseUrl}/containers/writer-projections/query`,
        async ({ request }) => {
          calls.push(await captureHttpCall(request));
          if (denyFetch) {
            return HttpResponse.json(
              { error: "Payment required" },
              { status: 402, statusText: "Payment Required" },
            );
          }
          return HttpResponse.json(
            encodeSingleContainerProjectionBatch(projection),
          );
        },
      ),
    );

    const client = new ApiClient(apiBaseUrl);
    await expect(
      client.getContainerWriterProjectionResult("container-1", {
        reportErrors: false,
      }),
    ).resolves.toMatchObject({ ok: false, status: 402 });

    denyFetch = false;
    await expect(
      client.getContainerWriterProjectionResult("container-1", {
        reportErrors: false,
      }),
    ).resolves.toEqual({ data: projection, ok: true });

    expect(calls).toHaveLength(2);
  },
);

testApiClient(
  "a projection queued behind the old plain read cannot start a new fetch after sign-in",
  async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let requests = 0;
    server.use(
      http.post(
        `${apiBaseUrl}/containers/writer-projections/query`,
        async () => {
          requests++;
          started.resolve();
          await release.promise;
          return HttpResponse.json({ error: "Unavailable" }, { status: 404 });
        },
      ),
    );
    const client = new ApiClient(apiBaseUrl);
    client.setAuthToken("first");
    const plain = client.getContainerWriterProjection("container-1");
    await started.promise;
    const pending = client.getContainerWriterProjectionResult("container-1", {
      reportErrors: false,
    });
    client.setAuthToken("next", { boundary: "replacement" });
    release.resolve();
    expect(await plain).toBeNull();
    await expect(pending).resolves.toMatchObject({
      ok: false,
      kind: "cancelled",
    });
    expect(requests).toBe(1);
  },
);
