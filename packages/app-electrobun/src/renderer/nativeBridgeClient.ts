import {
  ELECTROBUN_BLOB_TOTAL_LENGTH_HEADER,
  ELECTROBUN_NATIVE_BRIDGE_GLOBAL_KEY,
  ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER,
  ELECTROBUN_NATIVE_STORAGE_WIPE_PATH,
  type ElectrobunNativeBridgeConfig,
  parseNativeBridgeConfig,
} from "../nativeBridgeProtocol";

export interface ElectrobunNativeBridgeBinaryResponse {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly totalByteLength: number;
}

export interface ElectrobunNativeBridgeClient {
  postBinary(
    path: string,
    headers: Readonly<Record<string, string>>,
    body: Uint8Array<ArrayBuffer>,
  ): Promise<void>;
  postEmpty(path: string): Promise<void>;
  postJson(
    path: string,
    payload: unknown,
    options?: { readonly keepalive?: boolean | undefined },
  ): Promise<unknown>;
  postJsonForBytes(
    path: string,
    payload: unknown,
  ): Promise<ElectrobunNativeBridgeBinaryResponse | null>;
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
 * Resolves whether this renderer uses the native Rust host bridge or the
 * explicit worker fallback. When the build requires native storage, a missing
 * or disabled preload config fails closed instead of silently opening a
 * separate OPFS database.
 */
export function resolveElectrobunNativeStorageConfig(
  config: ElectrobunNativeBridgeConfig | null,
  requireNativeStorage: boolean,
): ElectrobunNativeBridgeConfig | null {
  if (config?.nativeStorage) {
    return config;
  }
  if (requireNativeStorage) {
    throw new Error(
      "Electrobun native storage bridge config was not injected by the host preload.",
    );
  }
  return null;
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
    async postBinary(path, headers, body) {
      const response = await fetchImpl(path, {
        body,
        headers: authHeaders({
          "content-type": "application/octet-stream",
          ...headers,
        }),
        method: "POST",
      });
      if (!response.ok) {
        throw new Error(
          `Electrobun native bridge binary request to ${path} failed (${await readErrorDetail(response)}).`,
        );
      }
    },
    postEmpty,
    async postJson(path, payload, options) {
      const response = await fetchImpl(path, {
        body: JSON.stringify(payload),
        headers: authHeaders({ "content-type": "application/json" }),
        keepalive: options?.keepalive,
        method: "POST",
      });
      if (!response.ok) {
        throw new Error(
          `Electrobun native bridge JSON request to ${path} failed (${await readErrorDetail(response)}).`,
        );
      }
      return response.json();
    },
    async postJsonForBytes(path, payload) {
      const response = await fetchImpl(path, {
        body: JSON.stringify(payload),
        headers: authHeaders({ "content-type": "application/json" }),
        method: "POST",
      });
      if (response.status === 204) {
        return null;
      }
      if (!response.ok) {
        throw new Error(
          `Electrobun native bridge read request to ${path} failed (${await readErrorDetail(response)}).`,
        );
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      const rawLength = response.headers.get(
        ELECTROBUN_BLOB_TOTAL_LENGTH_HEADER,
      );
      const parsedLength = rawLength ? Number(rawLength) : bytes.byteLength;
      const totalByteLength = Number.isSafeInteger(parsedLength)
        ? parsedLength
        : bytes.byteLength;
      return { bytes, totalByteLength };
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
