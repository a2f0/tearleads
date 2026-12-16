import { bytesToBase64 } from "@tearleads/encoding";

export interface PrincipalMutationJournalScope {
  readonly deviceSigner?:
    | {
        readonly deviceId: string;
        readonly fingerprint: string;
      }
    | null
    | undefined;
  readonly identityTrustDomain: string;
  readonly organizationId: string;
  readonly userId: string;
  readonly signingFingerprint: string;
}

export type { AuthoredPrincipalMutation } from "./principalMutationJournalShape";

const journalDomain = "tearleads.sdk.principal-mutation.v1";
const encoder = new TextEncoder();

function scopeJson(scope: PrincipalMutationJournalScope): string {
  const values = [
    scope.identityTrustDomain,
    scope.organizationId,
    scope.userId,
    scope.signingFingerprint,
    ...(scope.deviceSigner
      ? [scope.deviceSigner.deviceId, scope.deviceSigner.fingerprint]
      : []),
  ];
  if (values.some((value) => typeof value !== "string" || value.length === 0))
    throw new Error("Principal mutation journal requires a complete scope");
  return JSON.stringify([journalDomain, ...values]);
}

export async function principalMutationJournalScopeId(
  scope: PrincipalMutationJournalScope,
): Promise<string> {
  return bytesToBase64(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", encoder.encode(scopeJson(scope))),
    ),
  );
}
