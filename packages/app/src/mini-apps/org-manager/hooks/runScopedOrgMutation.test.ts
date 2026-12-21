import { expect, mock, test } from "bun:test";
import {
  PendingPrincipalMutationError,
  PrincipalMutationOutcomeUnknownError,
} from "@tearleads/client-sdk";
import { runScopedOrgMutation } from "./runScopedOrgMutation";

test("scoped org mutation owns current-scope busy and error state", async () => {
  const events: string[] = [];
  const logged: [string | Error, unknown][] = [];
  const logError = (message: string | Error, cause?: unknown) => {
    logged.push([message, cause]);
  };
  const setError = mock((error: string | null) =>
    events.push(`error:${error}`),
  );
  const setMutating = mock((mutating: boolean) =>
    events.push(`mutating:${mutating}`),
  );

  await runScopedOrgMutation({
    isOperationActive: () => true,
    logError,
    operationOrganizationId: "org-1",
    run: async () => {
      events.push("run");
    },
    setError,
    setMutating,
  });
  expect(events).toEqual([
    "mutating:true",
    "error:null",
    "run",
    "mutating:false",
  ]);
  expect(logged).toEqual([]);

  events.length = 0;
  const failure = new Error("failed");
  await runScopedOrgMutation({
    isOperationActive: () => true,
    logError,
    operationOrganizationId: "org-1",
    run: async () => {
      throw failure;
    },
    setError,
    setMutating,
  });
  expect(events).toEqual([
    "mutating:true",
    "error:null",
    "error:failed",
    "mutating:false",
  ]);
  // The failure is reported with the original Error as the cause, so the
  // diagnostics adapter (the only path to Sentry) receives it.
  expect(logged).toEqual([["Organization mutation failed", failure]]);

  events.length = 0;
  logged.length = 0;
  await runScopedOrgMutation({
    formatError: () => "Bob still has access to this folder. Try again.",
    isOperationActive: () => true,
    logError,
    operationOrganizationId: "org-1",
    run: async () => {
      throw failure;
    },
    setError,
    setMutating,
  });
  expect(events).toEqual([
    "mutating:true",
    "error:null",
    "error:Bob still has access to this folder. Try again.",
    "mutating:false",
  ]);
  expect(logged).toEqual([["Organization mutation failed", failure]]);
});

test("scoped org mutation leaves stale or unavailable scopes untouched", async () => {
  let active = true;
  const logError = mock((_message: string | Error, _cause?: unknown) => {});
  const setError = mock((_error: string | null) => {});
  const setMutating = mock((_mutating: boolean) => {});

  await runScopedOrgMutation({
    isOperationActive: () => active,
    logError,
    operationOrganizationId: "org-1",
    run: async () => {
      active = false;
      throw new Error("stale");
    },
    setError,
    setMutating,
  });
  expect(setError).toHaveBeenCalledTimes(1);
  expect(setMutating).toHaveBeenCalledTimes(1);
  // A stale scope's failure is not this panel's to report.
  expect(logError).not.toHaveBeenCalled();

  setError.mockClear();
  setMutating.mockClear();
  await runScopedOrgMutation({
    isOperationActive: () => false,
    logError,
    operationOrganizationId: "org-2",
    run: async () => {},
    setError,
    setMutating,
  });
  expect(setError).not.toHaveBeenCalled();
  expect(setMutating).not.toHaveBeenCalled();
});

for (const error of [
  new PendingPrincipalMutationError(),
  new PrincipalMutationOutcomeUnknownError(),
]) {
  test(`Org Manager catches ${error.name} from a policy API wrapper`, async () => {
    const setError = mock((_value: string | null) => {});
    const setMutating = mock((_value: boolean) => {});
    await expect(
      runScopedOrgMutation({
        isOperationActive: () => true,
        operationOrganizationId: "org-a",
        logError() {},
        setError,
        setMutating,
        run: async () => {
          throw error;
        },
      }),
    ).resolves.toBeUndefined();
    expect(setError).toHaveBeenLastCalledWith(error.message);
    expect(setMutating).toHaveBeenLastCalledWith(false);
  });
}

test("scoped org mutation lets the busy state paint before running", async () => {
  const events: string[] = [];
  const frames: FrameRequestCallback[] = [];
  const originalRequestAnimationFrame = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (callback) => {
    events.push("frame-requested");
    frames.push(callback);
    return frames.length;
  };
  try {
    const pending = runScopedOrgMutation({
      isOperationActive: () => true,
      logError: () => {},
      operationOrganizationId: "org-1",
      run: async () => {
        events.push("run");
      },
      setError: () => {},
      setMutating: (mutating) => events.push(`mutating:${mutating}`),
    });
    await Promise.resolve();
    expect(events).toEqual(["mutating:true", "frame-requested"]);

    frames.shift()?.(performance.now());
    await pending;
    expect(events).toEqual([
      "mutating:true",
      "frame-requested",
      "run",
      "mutating:false",
    ]);
  } finally {
    globalThis.requestAnimationFrame = originalRequestAnimationFrame;
  }
});
