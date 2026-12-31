import { expect } from "bun:test";
import { HttpResponse, http } from "msw";
import { createContainerWriterProjectionResponse } from "../../../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  type CapturedHttpCall,
  captureHttpCall,
  createDeferred,
  recordedRoute,
  server,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import { createErrorTrackingClient } from "../../../test/helpers/client/httpTestHelpers";
import { paymentRequiredResponse } from "../../../test/helpers/paymentRequiredTestHelpers";
import {
  encodeSingleContainerProjectionBatch,
  holdProjectionQuery,
} from "../../../test/helpers/writerProjectionWireTestHelpers";
import { ApiClient } from "../../ApiClient";

function stubDeferredPaymentRequiredProjection() {
  const calls: CapturedHttpCall[] = [];
  const finishFetch = createDeferred<void>();
  server.use(
    recordedRoute(
      "post",
      "/containers/writer-projections/query",
      calls,
      async () => {
        await finishFetch.promise;
        return paymentRequiredResponse({ error: "Payment required" });
      },
    ),
  );
  return { calls, finish: () => finishFetch.resolve() };
}

testApiClient(
  "concurrent container writer projection result callers share one failing fetch",
  async () => {
    const { calls, finish } = stubDeferredPaymentRequiredProjection();

    const client = new ApiClient(apiBaseUrl);
    const first = client.getContainerWriterProjectionResult("container-1", {
      reportErrors: false,
    });
    const second = client.getContainerWriterProjectionResult("container-1", {
      reportErrors: false,
    });
    finish();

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

function setupDeferredPaymentRequiredClient() {
  const { calls, finish } = stubDeferredPaymentRequiredProjection();
  const { client, errors } = createErrorTrackingClient();
  return { calls, client, finish, reportedErrors: errors };
}

testApiClient(
  "coalesced result callers apply their own reporting policy",
  async () => {
    const { calls, client, finish, reportedErrors } =
      setupDeferredPaymentRequiredClient();
    const silent = client.getContainerWriterProjectionResult("container-1", {
      reportErrors: false,
    });
    const reporting = client.getContainerWriterProjectionResult("container-1");
    finish();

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
    const { calls, client, finish, reportedErrors } =
      setupDeferredPaymentRequiredClient();
    const silentResult = client.getContainerWriterProjectionResult(
      "container-1",
      { reportErrors: false },
    );
    const plain = client.getContainerWriterProjection("container-1");
    finish();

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
      recordedRoute(
        "post",
        "/containers/writer-projections/query",
        calls,
        () =>
          denyFetch
            ? paymentRequiredResponse({ error: "Payment required" })
            : HttpResponse.json(
                encodeSingleContainerProjectionBatch(projection),
              ),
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
    const held = holdProjectionQuery("container", () =>
      HttpResponse.json({ error: "Unavailable" }, { status: 404 }),
    );
    const client = new ApiClient(apiBaseUrl);
    client.setAuthToken("first");
    const plain = client.getContainerWriterProjection("container-1");
    await held.started;
    const pending = client.getContainerWriterProjectionResult("container-1", {
      reportErrors: false,
    });
    client.setAuthToken("next", { boundary: "replacement" });
    held.release();
    expect(await plain).toBeNull();
    await expect(pending).resolves.toMatchObject({
      ok: false,
      kind: "cancelled",
    });
    expect(held.calls).toHaveLength(1);
  },
);
