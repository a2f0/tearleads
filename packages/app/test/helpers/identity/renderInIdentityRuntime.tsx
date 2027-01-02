import { beforeEach, expect } from "bun:test";
import type { Tearleads } from "@tearleads/client-sdk";
import {
  type RenderHookResult,
  type RenderResult,
  render,
  renderHook,
  waitFor,
} from "@testing-library/react";
import type { PropsWithChildren, ReactNode } from "react";
import type { AppHostConfig } from "../../../src/host/AppHostConfig";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../msw/server";
import { type RestoreList, undoAfterEach } from "../undoAfterEach";
import {
  cleanupIdentityManagerTestEnvironment,
  createIdentityManagerHostConfig,
  IdentityManagerTestRuntime,
  TestWebSocket,
} from "./identityManagerTestRuntime";

/**
 * Runs each test of a file against the mock server, on a socket that never
 * connects. Afterwards it takes the identity runtime down, then undoes what
 * the test pushed here.
 */
export function isolateIdentityRuntime(): RestoreList {
  const restores = undoAfterEach(
    cleanupIdentityManagerTestEnvironment,
    MOCK_SERVER_RESET_TIMEOUT_MS,
  );
  beforeEach(() => {
    const { WebSocket } = globalThis;
    Reflect.set(globalThis, "WebSocket", TestWebSocket);
    restores.push(() => {
      Reflect.set(globalThis, "WebSocket", WebSocket);
    });
  });
  return restores;
}

interface IdentityRuntimeOptions {
  readonly hostConfig?: AppHostConfig;
  /** Sees the SDK before any of the content does, to stub what that reads. */
  readonly onSdk?: (tearleads: Tearleads) => void;
  /** Puts the runtime itself inside something. */
  readonly around?: (runtime: ReactNode) => ReactNode;
  /** Puts the content inside something within the runtime. */
  readonly within?: ((content: ReactNode) => ReactNode) | undefined;
}

function identityRuntime({
  around = (runtime) => runtime,
  hostConfig = createIdentityManagerHostConfig(),
  onSdk,
  within = (content) => content,
}: IdentityRuntimeOptions) {
  let sdk: Tearleads | null = null;
  const onTearleadsReady = (ready: Tearleads) => {
    sdk = ready;
    onSdk?.(ready);
  };
  return {
    Runtime: ({ children }: PropsWithChildren) =>
      around(
        <IdentityManagerTestRuntime
          hostConfig={hostConfig}
          onTearleadsReady={onTearleadsReady}
        >
          {within(children)}
        </IdentityManagerTestRuntime>,
      ),
    sdk: async (): Promise<Tearleads> => {
      await waitFor(() => expect(sdk).not.toBeNull());
      if (!sdk) throw new Error("The identity runtime has no SDK.");
      return sdk;
    },
  };
}

/** Renders the content in an identity runtime, and waits for its SDK. */
export async function renderInIdentityRuntime(
  content: ReactNode,
  options: IdentityRuntimeOptions = {},
): Promise<{ readonly tearleads: Tearleads; readonly view: RenderResult }> {
  const { Runtime, sdk } = identityRuntime(options);
  const view = render(content, { wrapper: Runtime });
  return { tearleads: await sdk(), view };
}

/** Runs the hook in an identity runtime, and waits for its SDK. */
export async function renderHookInIdentityRuntime<Result>(
  useHook: () => Result,
  options: IdentityRuntimeOptions = {},
): Promise<{
  readonly tearleads: Tearleads;
  readonly view: RenderHookResult<Result, unknown>;
}> {
  const { Runtime, sdk } = identityRuntime(options);
  const view = renderHook(useHook, { wrapper: Runtime });
  return { tearleads: await sdk(), view };
}
