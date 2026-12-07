import { bytesToBase64 } from "@tearleads/encoding";
import {
  type OrganizationLeaveRequest,
  OrganizationLeaveRequestSchema,
} from "@tearleads/validators/util";
import type { SigningKeyPair } from "../signing/generateKeyPair";
import { sign } from "../signing/sign";
import { decodeCanonicalSignature, verify } from "../signing/verify";
import {
  organizationLeaveRequestFrame,
  organizationLeaveRequestFrameWithinBound,
} from "./organizationKeying";

type LeaveRequestPayload = Omit<OrganizationLeaveRequest, "signature">;

export function organizationLeaveRequestSigningBytes(
  payload: LeaveRequestPayload,
): Uint8Array {
  return organizationLeaveRequestFrame(payload);
}

/** Signs a member's request to leave one organization. */
export function signOrganizationLeaveRequest(
  payload: LeaveRequestPayload,
  keys: Pick<SigningKeyPair, "signingPrivateKey">,
): OrganizationLeaveRequest {
  return OrganizationLeaveRequestSchema.parse({
    ...payload,
    signature: bytesToBase64(
      sign(
        organizationLeaveRequestSigningBytes(payload),
        keys.signingPrivateKey,
      ),
    ),
  });
}

/**
 * Whether `value` is a well-formed leave request signed by the holder of
 * `publicKey`. Callers still check that it names the organization and member
 * they expect, and that the member has stayed in Members since the cited head.
 */
export function isValidOrganizationLeaveRequest(
  value: unknown,
  publicKey: Uint8Array,
): value is OrganizationLeaveRequest {
  const parsed = OrganizationLeaveRequestSchema.safeParse(value);
  if (!parsed.success) return false;
  const { signature: encoded, ...payload } = parsed.data;
  const signature = decodeCanonicalSignature(encoded);
  if (!signature) return false;
  const frame = organizationLeaveRequestFrameWithinBound(payload);
  return frame !== null && verify(signature, frame, publicKey);
}
