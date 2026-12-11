import { afterEach, expect, spyOn, test } from "bun:test";
import { cleanup, renderHook } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { createTestAppHostConfig } from "../../../test/helpers/appTestHostConfig";
import type { AppHostConfig } from "../../host/AppHostConfig";
import { AppHostConfigProvider } from "./AppHostConfigProvider";
import { useDetectDeviceDescriptor } from "./useDetectDeviceDescriptor";

afterEach(() => {
  cleanup();
});

function hostConfigWrapper(hostConfig: AppHostConfig) {
  return function Wrapper({ children }: PropsWithChildren) {
    return (
      <AppHostConfigProvider value={hostConfig}>
        {children}
      </AppHostConfigProvider>
    );
  };
}

test("detection refuses to guess without the host config", () => {
  // React reports the render error before rethrowing it.
  const consoleError = spyOn(console, "error").mockImplementation(
    () => undefined,
  );
  try {
    expect(() => renderHook(() => useDetectDeviceDescriptor())).toThrow(
      "useAppHostConfig must be used within an AppHostConfigProvider.",
    );
  } finally {
    consoleError.mockRestore();
  }
});

test("detection describes the shell the host config names", async () => {
  const desktop: AppHostConfig = {
    ...createTestAppHostConfig(),
    buildInfo: {
      commit: "test",
      packageVersions: {},
      target: "electrobun",
      version: "0.0.0",
    },
  };
  const { result } = renderHook(() => useDetectDeviceDescriptor(), {
    wrapper: hostConfigWrapper(desktop),
  });
  expect((await result.current()).platform).toBe("desktop");

  const web = renderHook(() => useDetectDeviceDescriptor(), {
    wrapper: hostConfigWrapper(createTestAppHostConfig()),
  });
  expect((await web.result.current()).platform).toBe("web");
});
