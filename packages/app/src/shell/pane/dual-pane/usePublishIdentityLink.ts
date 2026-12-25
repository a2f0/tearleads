import { useEffect } from "react";
import { useOptionalEngineHost } from "../../../providers/engine/EngineProvider";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useAppHostConfig } from "../../../providers/host/AppHostConfigProvider";
import { identityLinkAppUrl } from "../../../providers/identity-links/identityLinkAppUrl";
import { createIdentityLinkForUser } from "../../../providers/identity-links/useIdentityLinks";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import { useDualPane } from "./useDualPane";
import { usePaneSide } from "./usePaneSide";

/** Publishes this pane's identity link for the other pane to verify. */
export function usePublishIdentityLink(): void {
  const { peerUserIdsEnabled, setLeftIdentityLink, setRightIdentityLink } =
    useDualPane();
  const sdk = useTearleads();
  const engineAvailable = useOptionalEngineHost()?.available ?? false;
  const engineClient = useIdentityEngineClient();
  const { apiBaseUrl, identityLinkWebUrl } = useAppHostConfig();
  const runtime = useTearleadsRuntime();
  const userId = runtime.auth.userId;
  const userIdAcknowledged = sdk.session.userIdAcknowledged;
  const signingFingerprint = runtime.crypto.signingFingerprint;
  const side = usePaneSide();
  useEffect(() => {
    if (!peerUserIdsEnabled || !userId || !signingFingerprint) {
      return;
    }
    if (engineAvailable && (!engineClient || !userIdAcknowledged)) {
      return;
    }

    const setter = side === "left" ? setLeftIdentityLink : setRightIdentityLink;
    let active = true;
    let published: string | null = null;
    // The link never leaves this window, so its origin is only launch data
    // (as for a received token); verification uses the token's scope.
    let appUrl = "https://app.tearleads.com";
    try {
      appUrl = identityLinkAppUrl({
        apiBaseUrl,
        configuredUrl: identityLinkWebUrl,
        currentHref: window.location.href,
      });
    } catch {
      // A native host without a configured web app URL keeps the default.
    }
    void createIdentityLinkForUser({
      apiBaseUrl,
      appUrl,
      engineClient,
      sdk,
      userId,
    }).then(
      (link) => {
        if (!active || !link) return;
        published = link;
        setter(link);
      },
      () => undefined,
    );
    return () => {
      active = false;
      setter((current) => (current === published ? null : current));
    };
  }, [
    apiBaseUrl,
    engineAvailable,
    engineClient,
    identityLinkWebUrl,
    sdk,
    signingFingerprint,
    userId,
    userIdAcknowledged,
    side,
    peerUserIdsEnabled,
    setLeftIdentityLink,
    setRightIdentityLink,
  ]);
}
