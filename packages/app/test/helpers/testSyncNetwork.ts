import type { CreateDirectEngineTransportOptions } from "@tearleads/client-sdk";

export type TestSyncNetwork = NonNullable<
  CreateDirectEngineTransportOptions["syncNetwork"]
>;

function rewriteTestSyncWebSocketUrl(
  rawUrl: string,
  targetWsUrl: string | undefined,
): string {
  if (!targetWsUrl) {
    return rawUrl;
  }
  try {
    const parsed = new URL(rawUrl);
    const target = new URL(targetWsUrl);
    target.search = parsed.search;
    return target.toString();
  } catch {
    return rawUrl;
  }
}

/**
 * Sync over `globalThis.fetch` and `globalThis.WebSocket`, read at each call so
 * MSW and test spies see every request, with the socket sent to `wsUrl`.
 */
export function createTestSyncNetwork(
  wsUrl: string | undefined,
): TestSyncNetwork {
  return {
    createWebSocket: (url) =>
      new globalThis.WebSocket(rewriteTestSyncWebSocketUrl(url, wsUrl)),
    fetchImpl: (input, init) => globalThis.fetch(input, init),
  };
}
