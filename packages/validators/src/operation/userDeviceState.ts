import { z } from "zod";
import { registerJsonSchemaFragment } from "../jsonSchema";
import {
  CommitUserDeviceStateRequestSchema,
  isCommitUserDeviceStateRequest,
  OptionalKnownTransparencyCheckpointsHeadersSchema,
} from "../request";
import {
  CommitUserDeviceStateResponseSchema,
  isCommitUserDeviceStateResponse,
  isUserDeviceChainResponse,
  isUserDeviceKeysResponse,
  UserDeviceChainResponseSchema,
  UserDeviceKeysResponseSchema,
  UserDeviceStateErrorResponseSchema,
} from "../response";
import { uuidV4StringSchema } from "../schema";
import { transparencyProofOperationRefinements } from "../transparencyRefinements";
import { defineJsonOperation, operationFailures } from "./definition";

const NoPathParamsSchema = z.strictObject({});
const UserDeviceChainPathParamsSchema = z.strictObject({
  userId: uuidV4StringSchema,
});

const versionCursorJsonSchema = {
  type: "integer",
  minimum: 0,
  maximum: Number.MAX_SAFE_INTEGER,
} as const;
const versionCursorInput = registerJsonSchemaFragment(
  z.union([z.string(), z.number()]).refine((value) => {
    if (typeof value === "string" && !/^(0|[1-9][0-9]*)$/.test(value))
      return false;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 0;
  }),
  versionCursorJsonSchema,
);
const afterVersion = registerJsonSchemaFragment(
  versionCursorInput.transform(Number),
  versionCursorJsonSchema,
);

/** `afterVersion` resumes a chain read after the version a reader holds. */
export const UserDeviceChainQuerySchema = z.strictObject({
  afterVersion: afterVersion.optional(),
});

export type UserDeviceChainQuery = z.infer<typeof UserDeviceChainQuerySchema>;

export const commitUserDeviceStateOperation = defineJsonOperation({
  auth: "session",
  body: CommitUserDeviceStateRequestSchema,
  ...operationFailures([400, 401, 403, 404, 409, 429, 500], {
    400: UserDeviceStateErrorResponseSchema,
    403: UserDeviceStateErrorResponseSchema,
    409: UserDeviceStateErrorResponseSchema,
  }),
  headers: OptionalKnownTransparencyCheckpointsHeadersSchema,
  id: "auth.deviceState.commit",
  summary: "Commit the next user device state",
  description:
    "Appends one signed state to the signed-in user's device chain: genesis, which the root identity signs, or a successor that pairs a device, removes one, or rotates the user encryption key. The server verifies the state against the registered root identity and the stored chain, and that the key envelopes and sealed keyring are the ones the state signs. A state that does not extend the current head returns 409; sending the stored head again succeeds without change, so retrying after a 503 (which may follow a committed write if transparency proof assembly is unavailable) is safe. One a signer may not make (including device-signed states past the root-reserved headroom) returns 403, rapid commits return 429, and any other invalid state returns 400.",
  method: "PUT",
  params: NoPathParamsSchema,
  path: "/auth/device-state",
  responses: {
    200: CommitUserDeviceStateResponseSchema,
  },
  runtimeRefinements: [...transparencyProofOperationRefinements],
});

export const getUserDeviceChainOperation = defineJsonOperation({
  auth: "session",
  ...operationFailures([400, 401, 404, 409, 500]),
  headers: OptionalKnownTransparencyCheckpointsHeadersSchema,
  id: "auth.deviceState.chain",
  summary: "Read a user's device chain",
  description:
    "Returns one page of a user's signed device states, oldest first, each with the public keys it introduces, and the chain's head. Clients never trust the answer alone: they verify every state against the user's pinned root identity and their own checkpoint. `afterVersion` resumes after a version the reader already verified; a page holds at most 64 states, so read again from the last version until it reaches the head. A user with no chain returns an empty page and a null head. Any signed-in user may call it; an unknown user returns 404.",
  method: "GET",
  params: UserDeviceChainPathParamsSchema,
  path: "/auth/device-states/{userId}",
  query: UserDeviceChainQuerySchema,
  responses: {
    200: UserDeviceChainResponseSchema,
  },
  runtimeRefinements: [...transparencyProofOperationRefinements],
});

export const getUserDeviceKeysOperation = defineJsonOperation({
  auth: "session",
  ...operationFailures([400, 401, 404, 409, 500]),
  headers: OptionalKnownTransparencyCheckpointsHeadersSchema,
  id: "auth.deviceState.keys",
  summary: "Read the caller's key envelopes",
  description:
    "Returns what only the signed-in user's own devices need from the head of their device chain: the key epoch wrapped to each active device and to the recovery key, and the sealed keyring of earlier key epochs. A device unwraps its own envelope and checks the result against the verified chain. A user with no chain returns 404.",
  method: "GET",
  params: NoPathParamsSchema,
  path: "/auth/device-state/keys",
  responses: {
    200: UserDeviceKeysResponseSchema,
  },
  runtimeRefinements: [...transparencyProofOperationRefinements],
});

export const isCommitUserDeviceStateOperationRequest =
  isCommitUserDeviceStateRequest;
export const isCommitUserDeviceStateOperationResponse =
  isCommitUserDeviceStateResponse;
export const isGetUserDeviceChainOperationResponse = isUserDeviceChainResponse;
export const isGetUserDeviceKeysOperationResponse = isUserDeviceKeysResponse;
