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

/** Shared helper used by both `useIdentityLinks` and `useIdentityLinkResolver`. */
export async function createIdentityLinkForUser(input: {
  readonly apiBaseUrl: string;
  readonly engineClient?: EngineClient | null | undefined;
  readonly identityLinkWebUrl: string | undefined;
  readonly sdk: Tearleads;
  readonly userId: string;
}): Promise<string | null> {
  const appUrl = identityLinkAppUrl({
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
  const createLink = useCallback(
    () => sdk.userIdentities.createLink(appUrl()),
    [appUrl, sdk],
  );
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
