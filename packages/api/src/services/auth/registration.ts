import { toFingerprint } from "@tearleads/crypto";
import { base64ToBytes } from "@tearleads/encoding";
import type {
  KnownTransparencyCheckpoints,
  RegistrationRequest,
} from "@tearleads/validators/request";
import type { RegistrationResponse } from "@tearleads/validators/response";
import { resolveApiIdentityTrustDomain } from "../../apiIdentityTrustDomain";
import {
  isDuplicateRegistrationFingerprintError,
  LegalTermsOutdatedError,
  RegistrationError,
  runRegistrationWorkflow,
} from "../../workflows/auth/registration";
import { issueSignInChallenge } from "../../workflows/auth/signInChallenge";
import { toOrganizationProvisioningResponse } from "../../workflows/organizations/provision/provisionOrganizationResponse";
import type { ApiServiceRuntime } from "../runtime";
import { resolveProvisioningTransparencyProof } from "../transparency/objectProofAttachment";

export {
  isDuplicateRegistrationFingerprintError,
  LegalTermsOutdatedError,
  RegistrationError,
};

export async function registerUser(
  runtime: ApiServiceRuntime,
  input: RegistrationRequest,
  options: {
    readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
    readonly sourceIpAddress?: string | null | undefined;
    readonly requestUrl?: string;
  } = {},
): Promise<RegistrationResponse> {
  const signingKeyBytes = base64ToBytes(input.signingPublicKey);
  const encapsulationKeyBytes = base64ToBytes(input.encapsulationPublicKey);
  const fingerprint = await toFingerprint(signingKeyBytes);
  const encapsulationFingerprint = await toFingerprint(encapsulationKeyBytes);

  const result = await runRegistrationWorkflow(runtime.db, input, {
    identityTrustDomain: resolveApiIdentityTrustDomain(
      runtime.identityTrustDomain,
      options.requestUrl,
    ),
    encapsulationFingerprint,
    encapsulationKeyBytes,
    fingerprint,
    ip: options.sourceIpAddress ?? null,
    signingKeyBytes,
  });
  const challengeHex = await issueSignInChallenge(
    runtime.keyValueStore,
    fingerprint,
    result.enrolledDeviceId,
  );

  await runtime.eventPublisher.publish({
    type: "user_registered",
    userId: result.userId,
    fingerprint,
  });

  const provisioning = toOrganizationProvisioningResponse(
    result.userId,
    result,
  );
  const transparencyProof = await resolveProvisioningTransparencyProof(
    runtime,
    { includeUserRegistration: true, response: provisioning },
    { knownCheckpoints: options.knownCheckpoints, postCommit: true },
  );

  return {
    ...provisioning,
    ...result.commitCheckpoint,
    challenge: challengeHex,
    ...(transparencyProof === undefined ? {} : { transparencyProof }),
  };
}
