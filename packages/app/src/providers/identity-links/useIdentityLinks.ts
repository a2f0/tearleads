import type { Tearleads } from "@tearleads/client-sdk";
import { useCallback } from "react";
import { useAppHostConfig } from "../host/AppHostConfigProvider";
import { useTearleads } from "../sdk/TearleadsProvider";
import {
  identityLinkAppUrl,
  identityLinkFromToken,
} from "./identityLinkAppUrl";

/** Shared helper used by both `useIdentityLinks` and `useIdentityLinkResolver`. */
export async function createIdentityLinkForUser(input: {
  readonly apiBaseUrl: string;
  readonly identityLinkWebUrl: string | undefined;
  readonly sdk: Tearleads;
  readonly userId: string;
}): Promise<string | null> {
  return input.sdk.userIdentities.createLinkFor(
    input.userId,
    identityLinkAppUrl({
      apiBaseUrl: input.apiBaseUrl,
      configuredUrl: input.identityLinkWebUrl,
      currentHref: window.location.href,
    }),
  );
}

export function useIdentityLinks() {
  const sdk = useTearleads();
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
        identityLinkWebUrl,
        sdk,
        userId,
      }),
    [apiBaseUrl, identityLinkWebUrl, sdk],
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
    (link: string) => sdk.userIdentities.verifyLink(link),
    [sdk],
  );
  const resolveVerified = useCallback(
    (userId: string) => sdk.userIdentities.resolveVerified(userId),
    [sdk],
  );
  return {
    createLink,
    createLinkFor,
    verifyLink,
    resolveVerified,
    linkFromToken,
  };
}
