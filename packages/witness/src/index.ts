import { readBoundedHttpTextBody } from "@tearleads/api-shared/c2sp";
import {
  parseAddCheckpointRequest,
  verifyLogNoteSignature,
} from "./c2spProtocol";
import {
  parseWitnessWorkerConfig,
  type WitnessEnvRecord,
  type WitnessWorkerConfig,
} from "./config";
import { WitnessLogState } from "./witnessStateObject";

export { WitnessLogState };

const MAX_REQUEST_BODY_BYTES = 16_384;

export interface WitnessWorkerBindings extends WitnessEnvRecord {
  readonly WITNESS_LOG_STATE: DurableObjectNamespace<WitnessLogState>;
}

let cachedRawSlots: string | undefined;
let cachedRawLogs: string | undefined;
let cachedConfig: WitnessWorkerConfig | undefined;

function loadConfig(env: WitnessEnvRecord): WitnessWorkerConfig {
  if (
    cachedConfig === undefined ||
    cachedRawSlots !== env.WITNESS_SLOTS_JSON ||
    cachedRawLogs !== env.WITNESS_ALLOWED_LOGS_JSON
  ) {
    cachedConfig = parseWitnessWorkerConfig(env);
    cachedRawSlots = env.WITNESS_SLOTS_JSON;
    cachedRawLogs = env.WITNESS_ALLOWED_LOGS_JSON;
  }
  return cachedConfig;
}

function textResponse(
  body: string,
  status: number,
  contentType = "text/plain; charset=utf-8",
): Response {
  return new Response(body, {
    headers: {
      "cache-control": "no-store",
      "content-type": contentType,
      "x-content-type-options": "nosniff",
    },
    status,
  });
}

async function readBoundedTextBody(
  request: Request,
): Promise<
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly status: 400 | 413; readonly message: string }
> {
  const result = await readBoundedHttpTextBody(request, MAX_REQUEST_BODY_BYTES);
  if (result.ok) {
    return result;
  }
  return result.reason === "too-large"
    ? {
        message: "Request body exceeds maximum size",
        ok: false,
        status: 413,
      }
    : {
        message: "Request body is not valid UTF-8",
        ok: false,
        status: 400,
      };
}

async function handleAddCheckpoint(
  request: Request,
  env: WitnessWorkerBindings,
  config: WitnessWorkerConfig,
  slotId: string,
): Promise<Response> {
  if (request.method !== "POST") {
    return textResponse("Method Not Allowed\n", 405);
  }
  const slot = config.slotsById.get(slotId);
  if (slot === undefined) {
    return textResponse("Unknown witness slot\n", 404);
  }
  const body = await readBoundedTextBody(request);
  if (!body.ok) {
    return textResponse(`${body.message}\n`, body.status);
  }

  let parsed: ReturnType<typeof parseAddCheckpointRequest>;
  try {
    parsed = parseAddCheckpointRequest(body.text);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Malformed add-checkpoint body";
    return textResponse(`${message}\n`, 400);
  }

  const allowedLog = config.allowedLogsByOrigin.get(parsed.origin);
  if (allowedLog === undefined) {
    return textResponse("Unknown log origin\n", 404);
  }
  if (!verifyLogNoteSignature(parsed, allowedLog.vkey)) {
    return textResponse("Invalid log note signature\n", 403);
  }

  // Key the single-writer Durable Object by the witness signing key (not
  // slotId) + origin so renaming a slot without rotating its seed cannot reset
  // head state and equivocate under the same Ed25519 key.
  const durableId = env.WITNESS_LOG_STATE.idFromName(
    `${slot.publicKeyHex}:${parsed.origin}`,
  );
  const stub = env.WITNESS_LOG_STATE.get(durableId);
  const result = await stub.cosignCheckpoint({
    expectedPublicKeyHex: slot.publicKeyHex,
    noteBody: parsed.noteBody,
    oldSize: parsed.oldSize,
    origin: parsed.origin,
    proofNodesHex: parsed.proofNodes.map((node) =>
      Buffer.from(node).toString("hex"),
    ),
    rootHashHex: parsed.rootHashHex,
    slotId: slot.slotId,
    treeSize: parsed.treeSize,
  });
  return textResponse(result.body, result.status, result.contentType);
}

function handleHealthRequest(
  request: Request,
  config: WitnessWorkerConfig,
): Response {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return textResponse("Method Not Allowed\n", 405);
  }
  const payload = JSON.stringify({
    ok: true,
    slotCount: config.slotsById.size,
    slots: [...config.slotsById.keys()].sort(),
  });
  return textResponse(
    request.method === "HEAD" ? "" : payload,
    200,
    "application/json; charset=utf-8",
  );
}

function handleVkeyRequest(
  request: Request,
  config: WitnessWorkerConfig,
  slotId: string,
): Response {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return textResponse("Method Not Allowed\n", 405);
  }
  const slot = config.slotsById.get(slotId);
  if (slot === undefined) {
    return textResponse("Unknown witness slot\n", 404);
  }
  return textResponse(request.method === "HEAD" ? "" : `${slot.vkey}\n`, 200);
}

export async function handleWitnessFetch(
  request: Request,
  env: WitnessWorkerBindings,
): Promise<Response> {
  let config: WitnessWorkerConfig;
  try {
    config = loadConfig(env);
  } catch {
    return textResponse("Witness worker is not configured\n", 503);
  }

  const segments = new URL(request.url).pathname
    .split("/")
    .filter((part) => part.length > 0);
  if (segments.length === 1 && segments[0] === "health") {
    return handleHealthRequest(request, config);
  }
  if (segments.length === 2 && segments[1] === "vkey") {
    return handleVkeyRequest(request, config, segments[0] ?? "");
  }
  if (segments.length === 2 && segments[1] === "add-checkpoint") {
    return handleAddCheckpoint(request, env, config, segments[0] ?? "");
  }
  return textResponse("Not Found\n", 404);
}

export default {
  fetch(
    request: Request,
    env: WitnessWorkerBindings,
    _ctx: ExecutionContext,
  ): Promise<Response> {
    return handleWitnessFetch(request, env);
  },
};
