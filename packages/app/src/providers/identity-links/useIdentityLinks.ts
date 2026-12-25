import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import {
  createEngineIdentityLinkForUser,
  resolveEngineVerifiedIdentity,
  verifyEngineIdentityLink,
} from "@tearleads/client-sdk/engine-workflows";
import { useCallback } from "react";
import { useIdentityEngineClient } from "../engine/useIdentityEngineClient";
import { useAppHostConfig } from "../host/AppHostConfigProvider";
import { useTearleads } from "../sdk/TearleadsProvider";
import {
  identityLinkAppUrl,
  identityLinkFromToken,
} from "./identityLinkAppUrl";

const SIGN_IN_TO_SHARE_ERROR = "Sign in before sharing your identity link.";

/** Shared helper used by `useIdentityLinks`, `useIdentityLinkResolver`, and `usePublishIdentityLink`. */
export async function createIdentityLinkForUser(input: {
  readonly apiBaseUrl: string;
  readonly appUrl?: string | undefined;
  readonly engineClient?: EngineClient | null | undefined;
  readonly identityLinkWebUrl?: string | undefined;
  readonly sdk: Tearleads;
  readonly userId: string;
}): Promise<string | null> {
  const appUrl =
    input.appUrl ??
    identityLinkAppUrl({
      apiBaseUrl: input.apiBaseUrl,
      configuredUrl: input.identityLinkWebUrl,
      currentHref: window.location.href,
    });
  if (input.engineClient) {
    return createEngineIdentityLinkForUser({
      apiBaseUrl: input.apiBaseUrl,
      appUrl,
      client: input.engineClient,
      sdk: input.sdk,
      userId: input.userId,
    });
  }
  return input.sdk.userIdentities.createLinkFor(input.userId, appUrl);
}

export function useIdentityLinks() {
  const sdk = useTearleads();
  const engineClient = useIdentityEngineClient();
  const { apiBaseUrl, identityLinkWebUrl } = useAppHostConfig();
  const appUrl = useCallback(
    () =>
      identityLinkAppUrl({
        apiBaseUrl,
        configuredUrl: identityLinkWebUrl,
        currentHref: window.location.href,
      }),
    [apiBaseUrl, identityLinkWebUrl],
  );
  const createLink = useCallback(async () => {
    const url = appUrl();
    const userId = sdk.session.userId;
    const link = userId
      ? await createIdentityLinkForUser({
          apiBaseUrl,
          appUrl: url,
          engineClient,
          sdk,
          userId,
        })
      : null;
    if (!link) {
      throw new Error(SIGN_IN_TO_SHARE_ERROR);
    }
    return link;
  }, [apiBaseUrl, appUrl, engineClient, sdk]);
  const createLinkFor = useCallback(
    // Async so an unconfigured app URL rejects instead of throwing.
    (userId: string) =>
      createIdentityLinkForUser({
        apiBaseUrl,
        engineClient,
        identityLinkWebUrl,
        sdk,
        userId,
      }),
    [apiBaseUrl, engineClient, identityLinkWebUrl, sdk],
  );
  const linkFromToken = useCallback(
    (token: string) =>
      identityLinkFromToken(token, {
        apiBaseUrl,
        configuredUrl: identityLinkWebUrl,
        currentHref: window.location.href,
      }),
    [apiBaseUrl, identityLinkWebUrl],
  );
  const verifyLink = useCallback(
    (link: string) =>
      engineClient
        ? verifyEngineIdentityLink({
            apiBaseUrl,
            client: engineClient,
            link,
            sdk,
          })
        : sdk.userIdentities.verifyLink(link),
    [apiBaseUrl, engineClient, sdk],
  );
  const resolveVerified = useCallback(
    (userId: string) =>
      engineClient
        ? resolveEngineVerifiedIdentity({
            client: engineClient,
            sdk,
            userId,
          })
        : sdk.userIdentities.resolveVerified(userId),
    [engineClient, sdk],
  );
  return {
    createLink,
    createLinkFor,
    verifyLink,
    resolveVerified,
    linkFromToken,
  };
}
