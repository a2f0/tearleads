export interface ProxiedApiRequest {
  authorization: string | null;
  knownManifestsCount?: number;
  method: string;
  requestBody: string | null;
  requestBodyBytes: number;
  responseBody: string;
  responseBodyBytes: number;
  status: number;
  url: string;
}

function countKnownManifests(
  header: string | null,
  requestBody: string | null,
): number {
  let count = header
    ? header
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0).length
    : 0;
  if (requestBody) {
    try {
      const parsed: unknown = JSON.parse(requestBody);
      const known =
        typeof parsed === "object" && parsed !== null
          ? Reflect.get(parsed, "knownCitations")
          : null;
      if (typeof known === "object" && known !== null) {
        for (const key of ["manifests", "kekLevels", "directories"]) {
          const list = Reflect.get(known, key);
          if (Array.isArray(list)) count += list.length;
        }
      }
    } catch {
      // Ignore non-JSON bodies.
    }
  }
  return count;
}

export async function recordProxiedApiResponse(input: {
  request: Request;
  requestBody: ArrayBuffer | null;
  response: Response;
}): Promise<{ record: ProxiedApiRequest; responseBytes: ArrayBuffer }> {
  const responseBytes = await input.response.arrayBuffer();
  const decoder = new TextDecoder();
  const decodedRequestBody =
    input.requestBody === null ? null : decoder.decode(input.requestBody);
  return {
    record: {
      authorization: input.request.headers.get("authorization"),
      knownManifestsCount: countKnownManifests(
        input.request.headers.get("x-known-manifests"),
        decodedRequestBody,
      ),
      method: input.request.method,
      requestBody: decodedRequestBody,
      requestBodyBytes: input.requestBody?.byteLength ?? 0,
      responseBody: decoder.decode(responseBytes),
      responseBodyBytes: responseBytes.byteLength,
      status: input.response.status,
      url: input.request.url,
    },
    responseBytes,
  };
}
