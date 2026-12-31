import { spyOn } from "bun:test";
import { testApiClient } from "../../../test/helpers/apiClientTestHarness";
import {
  expectCancelledContextChanged,
  runPrincipalPolicyDeadlineRequest,
} from "../../../test/helpers/client/principalHistoryTestHelpers";
import { ApiRequestRuntime } from "../../apiRequestRuntime";

testApiClient(
  "caller cancellation wins when a late transport also exceeds its deadline",
  async () => {
    const runtime = new ApiRequestRuntime("http://localhost:3000");
    const controller = new AbortController();
    const reportFailure = runtime.responseRequest.reportFailure;
    const request = spyOn(runtime, "responseRequest").mockImplementation(
      Object.assign(
        async () => {
          controller.abort();
          await Bun.sleep(250);
          return { ok: true as const, data: Response.json({}) };
        },
        { reportFailure },
      ),
    );
    Object.assign(request, { reportFailure });
    try {
      const result = await runPrincipalPolicyDeadlineRequest(runtime, 100, {
        reportErrors: false,
        signal: controller.signal,
      });
      expectCancelledContextChanged(result);
    } finally {
      request.mockRestore();
    }
  },
);
