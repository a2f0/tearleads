import { ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER } from "./nativeBridgeProtocol";
import {
  createElectrobunNativeBridgeClient,
  type ElectrobunNativeBridgeClient,
} from "./renderer/nativeBridgeClient";

export function createTestBridgeRequest(
  path: string,
  options: {
    readonly body?: unknown;
    readonly headers?: Readonly<Record<string, string>> | undefined;
    readonly method?: string | undefined;
    readonly token?: string | undefined;
  } = {},
): Request {
  return new Request(`http://127.0.0.1:3002${path}`, {
    ...(options.body !== undefined
      ? { body: JSON.stringify(options.body) }
      : {}),
    headers: {
      ...(options.body !== undefined
        ? { "content-type": "application/json" }
        : {}),
      host: "127.0.0.1:3002",
      origin: "http://127.0.0.1:3002",
      ...(options.token !== undefined
        ? { [ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER]: options.token }
        : {}),
      ...options.headers,
    },
    method: options.method ?? "POST",
  });
}

export function createStubNativeSyncHandleMethods() {
  return {
    enableNativeSync: ({ enabled }: { readonly enabled: boolean }) => ({
      epoch: enabled ? 1 : 0,
      ok: true as const,
    }),
    pollEventsJson: (epoch: number) =>
      JSON.stringify({ closed: true, epoch, events: [] }),
  };
}

export function createTestLoopbackBridgeClient(
  token: string,
  handler: (req: Request) => Promise<Response | null>,
  onPath?: (path: string) => void,
): ElectrobunNativeBridgeClient {
  return createElectrobunNativeBridgeClient(token, async (path, init) => {
    onPath?.(path);
    const headers = new Headers(init?.headers);
    headers.set("host", "127.0.0.1:3002");
    headers.set("origin", "http://127.0.0.1:3002");
    const response = await handler(
      new Request(`http://127.0.0.1:3002${path}`, { ...init, headers }),
    );
    if (!response) {
      throw new Error(`Unhandled native bridge path: ${path}`);
    }
    return response;
  });
}
