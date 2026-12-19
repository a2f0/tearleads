/**
 * The pauses before each further attempt. Together they outlast a short
 * network drop, and a deploy that has not reached every server yet.
 */
const RETRY_DELAYS_MS = [500, 2_000, 4_000] as const;

/**
 * How the preload in index.html asks for the file. WebKit reuses a preload only
 * for a request like this one, and downloads the file again for any other.
 */
export const PAGE_CORE_REQUEST = {
  credentials: "include",
  mode: "no-cors",
} as const satisfies RequestInit;

interface FetchPageCoreOptions {
  readonly fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  readonly wait?: (delayMs: number) => Promise<void>;
}

function waitFor(delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

async function compilePageCore(
  response: Response,
): Promise<WebAssembly.Module> {
  // Streaming compilation refuses every other content type, and a proxy may
  // have changed it. The bytes compile either way.
  const contentType = response.headers.get("content-type")?.trim();
  if (
    contentType?.toLowerCase() === "application/wasm" &&
    typeof WebAssembly.compileStreaming === "function"
  ) {
    return WebAssembly.compileStreaming(response);
  }
  return WebAssembly.compile(await response.arrayBuffer());
}

/** Downloads and compiles the page core, retrying a failed or damaged file. */
export async function fetchPageCore(
  url: string,
  {
    fetch: request = globalThis.fetch,
    wait = waitFor,
  }: FetchPageCoreOptions = {},
): Promise<WebAssembly.Module> {
  // The first request reuses the preload in index.html. Later ones skip the
  // HTTP cache, which may hold the damaged copy.
  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await request(
        url,
        attempt === 0
          ? PAGE_CORE_REQUEST
          : { ...PAGE_CORE_REQUEST, cache: "reload" },
      );
      if (!response.ok) {
        throw new Error(`The page core request failed (${response.status}).`);
      }
      return await compilePageCore(response);
    } catch (error) {
      const delayMs = RETRY_DELAYS_MS[attempt];
      if (delayMs === undefined) throw error;
      await wait(delayMs);
    }
  }
}
