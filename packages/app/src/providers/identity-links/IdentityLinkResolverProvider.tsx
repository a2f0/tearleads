import { createContext, useContext, useMemo } from "react";
import { useOptionalAppCapabilities } from "../host/AppCapabilitiesProvider";
import { useOptionalAppHostConfig } from "../host/AppHostConfigProvider";
import {
  useOptionalTearleads,
  useOptionalTearleadsRuntime,
} from "../sdk/TearleadsProvider";
import { identityLinkAppUrl } from "./identityLinkAppUrl";

/**
 * Resolves another user's identity link for display surfaces. A new value is
 * provided whenever the signed-in identity or the active database changes, so
 * consumers can key their requests by it.
 */
export interface IdentityLinkResolver {
  readonly createLinkFor: (userId: string) => Promise<string | null>;
  /** False once the database this resolver was created for is replaced. */
  readonly isCurrent: () => boolean;
}

export const IdentityLinkResolverContext =
  createContext<IdentityLinkResolver | null>(null);

export function useIdentityLinkResolver(): IdentityLinkResolver {
  const explicit = useContext(IdentityLinkResolverContext);
  const hasCapabilities = useOptionalAppCapabilities() !== null;
  const hostConfig = useOptionalAppHostConfig();
  const sdk = useOptionalTearleads();
  const runtime = useOptionalTearleadsRuntime();
  const apiBaseUrl = hostConfig?.apiBaseUrl ?? null;
  const identityLinkWebUrl = hostConfig?.identityLinkWebUrl;
  const domainScope = sdk?.domainScope ?? null;
  const hasRuntime = runtime !== null;
  const authUserId = runtime?.auth.userId ?? null;
  const signingFingerprint = runtime?.crypto.signingFingerprint ?? null;

  const derived = useMemo<IdentityLinkResolver | null>(() => {
    if (
      explicit !== null ||
      !hasCapabilities ||
      sdk === null ||
      !hasRuntime ||
      apiBaseUrl === null ||
      domainScope === null
    ) {
      return null;
    }
    return {
      createLinkFor: async (userId: string) =>
        sdk.userIdentities.createLinkFor(
          userId,
          identityLinkAppUrl({
            apiBaseUrl,
            configuredUrl: identityLinkWebUrl,
            currentHref: window.location.href,
          }),
        ),
      isCurrent: () => {
        const current = sdk.runtime.input();
        return (
          sdk.domainScope === domainScope &&
          current.auth.userId === authUserId &&
          current.crypto.signingFingerprint === signingFingerprint
        );
      },
    };
  }, [
    apiBaseUrl,
    authUserId,
    domainScope,
    explicit,
    hasCapabilities,
    hasRuntime,
    identityLinkWebUrl,
    sdk,
    signingFingerprint,
  ]);

  const resolver = explicit ?? derived;
  if (!resolver) {
    throw new Error(
      "useIdentityLinkResolver must be used within an IdentityLinkResolverProvider.",
    );
  }
  return resolver;
}
