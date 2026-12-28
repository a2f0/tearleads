import {
  createElectrobunNativeBridgeClient,
  type ElectrobunNativeBridgeClient,
} from "./renderer/nativeBridgeClient";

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
