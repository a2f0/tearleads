import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { resolveEngineOrgSigner } from "./engineOrgSigner";

/** The signed-in user who reads verified policies, or null without one. */
export async function resolvePolicyReader(input: {
  readonly apiBaseUrl?: string | undefined;
  readonly client: EngineClient;
  readonly tearleads: Tearleads;
}) {
  const { apiBaseUrl, client, tearleads } = input;
  const runtime = tearleads.runtime.input();
  const organizationId =
    runtime.auth.organizationId ?? tearleads.session.organizationId;
  const userId = runtime.auth.userId ?? tearleads.session.userId;
  const rootSigningFingerprint =
    runtime.crypto.signingFingerprint ?? tearleads.identity.signingFingerprint;
  if (
    !runtime.auth.isAuthenticated ||
    !organizationId ||
    !userId ||
    !rootSigningFingerprint
  ) {
    return null;
  }
  const signer = await resolveEngineOrgSigner({
    apiBaseUrl,
    client,
    crypto: runtime.crypto,
    rootFingerprint: rootSigningFingerprint,
    userId,
  });
  if (!signer) return null;
  return { organizationId, runtime, signer, userId };
}
