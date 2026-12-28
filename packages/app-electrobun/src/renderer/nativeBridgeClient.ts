import {
  ELECTROBUN_NATIVE_BRIDGE_GLOBAL_KEY,
  ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER,
  ELECTROBUN_NATIVE_STORAGE_WIPE_PATH,
  type ElectrobunNativeBridgeConfig,
  parseNativeBridgeConfig,
} from "../nativeBridgeProtocol";

export interface ElectrobunBridgeJsonOptions {
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly keepalive?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface ElectrobunNativeBridgeClient {
  postBinary(
    path: string,
    body: Uint8Array,
    headers?: Readonly<Record<string, string>>,
  ): Promise<Uint8Array>;
  postEmpty(path: string): Promise<void>;
  postJson(
    path: string,
    payload: unknown,
    options?: ElectrobunBridgeJsonOptions,
  ): Promise<unknown>;
  postJsonNoContent(path: string, payload: unknown): Promise<void>;
  wipeStorage(): Promise<void>;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

async function readErrorDetail(response: Response): Promise<string> {
  try {
    const text = (await response.text()).trim();
    if (text.length > 0) {
      return text;
    }
  } catch {
    // Fall back to HTTP status line when response text cannot be read.
  }
  return `${response.status} ${response.statusText}`.trim();
}

/**
 * Reads the per-launch bridge config injected into the WebView by Electrobun's
 * native `BrowserWindow` preload script (never served over HTTP).
 */
export function readElectrobunNativeBridgeConfig(
  scope: object | null = globalThis,
): ElectrobunNativeBridgeConfig | null {
  if (!scope) {
    return null;
  }
  return parseNativeBridgeConfig(
    Reflect.get(scope, ELECTROBUN_NATIVE_BRIDGE_GLOBAL_KEY),
  );
}

/**
 * Resolves the required native Rust host bridge config injected by Electrobun's
 * preload script. Always fails closed when missing or disabled rather than
 * falling back to WebView OPFS workers.
 */
export function resolveElectrobunNativeStorageConfig(
  config: ElectrobunNativeBridgeConfig | null,
): ElectrobunNativeBridgeConfig {
  if (config?.nativeStorage) {
    return config;
  }
  throw new Error(
    "Electrobun native storage bridge config was not injected by the host preload.",
  );
}

export function createElectrobunNativeBridgeClient(
  token: string,
  fetchImpl: FetchLike = globalThis.fetch,
): ElectrobunNativeBridgeClient {
  if (token.length === 0) {
    throw new Error("Electrobun native bridge token must be non-empty.");
  }

  function authHeaders(
    extra?: Readonly<Record<string, string>>,
  ): Record<string, string> {
    return {
      ...extra,
      [ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER]: token,
    };
  }

  async function postEmpty(path: string): Promise<void> {
    const response = await fetchImpl(path, {
      headers: authHeaders(),
      method: "POST",
    });
    if (!response.ok) {
      throw new Error(
        `Electrobun native bridge request to ${path} failed (${await readErrorDetail(response)}).`,
      );
    }
  }

  return {
    async postBinary(path, body, extraHeaders) {
      const requestCopy = new Uint8Array(body);
      try {
        const response = await fetchImpl(path, {
          body: requestCopy,
          headers: authHeaders({
            ...extraHeaders,
            "content-type": "application/octet-stream",
          }),
          method: "POST",
        });
        if (!response.ok) {
          throw new Error(
            `Electrobun native bridge binary request to ${path} failed (${await readErrorDetail(response)}).`,
          );
        }
        return new Uint8Array(await response.arrayBuffer());
      } finally {
        requestCopy.fill(0);
      }
    },
    postEmpty,
    async postJson(path, payload, options) {
      const response = await fetchImpl(path, {
        body: JSON.stringify(payload),
        headers: authHeaders({
          ...options?.headers,
          "content-type": "application/json",
        }),
        keepalive: options?.keepalive,
        method: "POST",
        signal: options?.signal,
      });
      if (!response.ok) {
        throw new Error(
          `Electrobun native bridge JSON request to ${path} failed (${await readErrorDetail(response)}).`,
        );
      }
      return response.json();
    },
    async postJsonNoContent(path, payload) {
      const response = await fetchImpl(path, {
        body: JSON.stringify(payload),
        headers: authHeaders({ "content-type": "application/json" }),
        method: "POST",
      });
      if (!response.ok) {
        throw new Error(
          `Electrobun native bridge request to ${path} failed (${await readErrorDetail(response)}).`,
        );
      }
    },
    wipeStorage() {
      return postEmpty(ELECTROBUN_NATIVE_STORAGE_WIPE_PATH);
    },
  };
}
