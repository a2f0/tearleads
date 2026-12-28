import { NativeBridgeStatusError } from "./nativeScopedLock";

const UTF8_DECODER = new TextDecoder();
export const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

export class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PayloadTooLargeError";
  }
}

export function jsonNoStore(body: unknown, status = 200): Response {
  return Response.json(body, { headers: NO_STORE_HEADERS, status });
}

export function textNoStore(message: string, status: number): Response {
  return new Response(message, { headers: NO_STORE_HEADERS, status });
}

export function emptyNoStore(status = 204): Response {
  return new Response(null, { headers: NO_STORE_HEADERS, status });
}

export function errorMessage(error: unknown): string {
  return error instanceof Error && error.message.length > 0
    ? error.message
    : String(error);
}

export function readRequiredString(body: object, field: string): string | null {
  const value = Reflect.get(body, field);
  return typeof value === "string" && value.length > 0 ? value : null;
}

export async function readBoundedBinaryBody(
  req: Request,
  maxBytes: number,
): Promise<Uint8Array> {
  const declaredLength = req.headers.get("content-length");
  if (declaredLength !== null) {
    const parsedLength = Number(declaredLength);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      throw new PayloadTooLargeError(`Request body exceeds ${maxBytes} bytes.`);
    }
  }
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (bytes.byteLength > maxBytes) {
    throw new PayloadTooLargeError(`Request body exceeds ${maxBytes} bytes.`);
  }
  return bytes;
}

export async function readBoundedJsonObject(
  req: Request,
  maxBytes: number,
): Promise<object | "too-large" | null> {
  let bytes: Uint8Array;
  try {
    bytes = await readBoundedBinaryBody(req, maxBytes);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return "too-large";
    }
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(UTF8_DECODER.decode(bytes));
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function createBoundedPostJsonBridge<TManager>(config: {
  readonly dispatch: (
    pathname: string,
    body: object,
    manager: TManager,
  ) => Promise<Response>;
  readonly maxBytes: number;
  readonly paths: readonly string[];
  readonly subject: string;
}): {
  readonly handle: (
    pathname: string,
    req: Request,
    manager: TManager | null,
  ) => Promise<Response>;
  readonly matches: (pathname: string) => boolean;
} {
  const pathSet = new Set(config.paths);
  return {
    matches: (pathname) => pathSet.has(pathname),
    async handle(pathname, req, manager) {
      if (req.method !== "POST") {
        return textNoStore("Method not allowed", 405);
      }
      if (!manager) {
        return textNoStore(
          `Native ${config.subject} backend is unavailable.`,
          503,
        );
      }
      const body = await readBoundedJsonObject(req, config.maxBytes);
      if (body === "too-large") {
        return textNoStore(
          `${config.subject} request payload is too large.`,
          413,
        );
      }
      if (!body) {
        return textNoStore(`Invalid ${config.subject} request payload.`, 400);
      }
      try {
        return await config.dispatch(pathname, body, manager);
      } catch (error) {
        if (error instanceof NativeBridgeStatusError) {
          return textNoStore(error.message, error.status);
        }
        return textNoStore(errorMessage(error), 500);
      }
    },
  };
}
