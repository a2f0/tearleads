import { beforeEach, expect, spyOn, test } from "bun:test";
import type { Tearleads } from "@tearleads/client-sdk";
import {
  decodeIdentityLink,
  generateKemSeedAndKeyPair,
  generateSigningKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { act, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { createIdentityManagerHostConfig } from "../../../test/helpers/identity/identityManagerTestRuntime";
import {
  isolateIdentityRuntime,
  renderInIdentityRuntime,
} from "../../../test/helpers/identity/renderInIdentityRuntime";
import { resetMockServer } from "../../../test/helpers/msw/server";
import {
  DualPaneProvider,
  PaneSideProvider,
  useDualPane,
  usePublishIdentityLink,
} from "../../shell/pane/dual-pane";
import { useIdentityEngineClient } from "../engine/useIdentityEngineClient";
import { useIdentityLinks } from "./useIdentityLinks";

const API_BASE_URL = "http://localhost:3001/api";
const APP_URL = "https://app.example.test";
const USER_ID = "33333333-3333-4333-8333-333333333333";

const restores = isolateIdentityRuntime();
beforeEach(() => restores.push(() => resetMockServer()));

function createPathApiHostConfig() {
  return createIdentityManagerHostConfig().withOverrides({
    apiBaseUrl: API_BASE_URL,
    identityLinkWebUrl: APP_URL,
  });
}

async function signInWithSeed(tearleads: Tearleads, seed: number) {
  const signingKeyPair = generateSigningKeyPair(new Uint8Array(32).fill(seed));
  const signingFingerprint = await toFingerprint(
    signingKeyPair.signingPublicKey,
  );
  await tearleads.identity.setKeyPairs({
    encapsulationKeyPair: generateKemSeedAndKeyPair(),
    signingFingerprint,
    signingKeyPair,
  });
  tearleads.session.setContext({
    authToken: "test-token",
    containerId: "container-1",
    isAuthenticated: true,
    organizationId: "org-1",
    userId: USER_ID,
  });
}

test("useIdentityLinks.createLink uses the engine instead of sdk.userIdentities.createLink", async () => {
  const state: {
    createLink: (() => Promise<string>) | null;
    engineReady: boolean;
  } = { createLink: null, engineReady: false };

  function Probe() {
    const links = useIdentityLinks();
    const client = useIdentityEngineClient();
    state.createLink = links.createLink;
    state.engineReady = client !== null;
    return null;
  }

  const { tearleads: sdk } = await renderInIdentityRuntime(<Probe />, {
    hostConfig: createPathApiHostConfig(),
  });
  if (!state.createLink) throw new Error("Expected a createLink callback.");
  await expect(state.createLink()).rejects.toThrow(
    "Sign in before sharing your identity link.",
  );

  const sdkCreateLinkSpy = spyOn(sdk.userIdentities, "createLink");
  const sdkCreateLinkForSpy = spyOn(sdk.userIdentities, "createLinkFor");

  await act(async () => {
    await signInWithSeed(sdk, 21);
  });
  await waitFor(() => expect(state.engineReady).toBe(true));

  const engineLink = await state.createLink();
  expect(sdkCreateLinkSpy).not.toHaveBeenCalled();
  expect(sdkCreateLinkForSpy).not.toHaveBeenCalled();
  expect(decodeIdentityLink(engineLink)).toMatchObject({
    identityTrustDomain: API_BASE_URL,
    userId: USER_ID,
  });

  sdkCreateLinkSpy.mockRestore();
  sdkCreateLinkForSpy.mockRestore();
  expect(engineLink).toBe(await sdk.userIdentities.createLink(APP_URL));
});

async function renderPublisher(
  hostConfig: ReturnType<typeof createPathApiHostConfig>,
) {
  const state: {
    engineReady: boolean;
    publishedLeft: string | null;
  } = { engineReady: false, publishedLeft: null };

  function Publisher() {
    usePublishIdentityLink();
    const client = useIdentityEngineClient();
    const { leftIdentityLink } = useDualPane();
    state.engineReady = client !== null;
    useEffect(() => {
      state.publishedLeft = leftIdentityLink;
    }, [leftIdentityLink]);
    return null;
  }

  const { tearleads: sdk } = await renderInIdentityRuntime(<Publisher />, {
    around: (runtime) => (
      <DualPaneProvider peerUserIdsEnabled>
        <PaneSideProvider side="left">{runtime}</PaneSideProvider>
      </DualPaneProvider>
    ),
    hostConfig,
  });
  return { sdk, state };
}

test("usePublishIdentityLink waits for the engine and publishes without calling sdk.userIdentities.createLink", async () => {
  const { sdk, state } = await renderPublisher(createPathApiHostConfig());
  const sdkCreateLinkSpy = spyOn(sdk.userIdentities, "createLink");
  const sdkCreateLinkForSpy = spyOn(sdk.userIdentities, "createLinkFor");

  await act(async () => {
    await signInWithSeed(sdk, 22);
  });

  await waitFor(() => expect(state.publishedLeft).toBeTruthy());
  expect(sdkCreateLinkSpy).not.toHaveBeenCalled();
  expect(sdkCreateLinkForSpy).not.toHaveBeenCalled();

  sdkCreateLinkSpy.mockRestore();
  sdkCreateLinkForSpy.mockRestore();
  expect(state.publishedLeft).toBe(
    await sdk.userIdentities.createLink(APP_URL),
  );
});

test("usePublishIdentityLink holds off until userId is acknowledged", async () => {
  const { sdk, state } = await renderPublisher(createPathApiHostConfig());
  const signingKeyPair = generateSigningKeyPair(new Uint8Array(32).fill(23));
  const signingFingerprint = await toFingerprint(
    signingKeyPair.signingPublicKey,
  );
  await act(async () => {
    await sdk.identity.setKeyPairs({
      encapsulationKeyPair: generateKemSeedAndKeyPair(),
      signingFingerprint,
      signingKeyPair,
    });
    sdk.session.setUserId(USER_ID);
  });
  await waitFor(() => expect(state.engineReady).toBe(true));
  expect(sdk.session.userIdAcknowledged).toBe(false);
  await act(async () => {
    await Promise.resolve();
  });
  expect(state.publishedLeft).toBeNull();

  await act(async () => {
    sdk.session.setContext({
      authToken: "test-token",
      containerId: "container-1",
      isAuthenticated: true,
      organizationId: "org-1",
      userId: USER_ID,
    });
  });
  await waitFor(() => expect(state.publishedLeft).toBeTruthy());
  expect(state.publishedLeft).toBe(
    await sdk.userIdentities.createLink(APP_URL),
  );
});

test("usePublishIdentityLink falls back when EngineProvider has no engine factory", async () => {
  const { sdk, state } = await renderPublisher(
    createPathApiHostConfig().withOverrides({
      createEngineClient: undefined,
      deleteEngineDatabase: undefined,
    }),
  );

  await act(async () => {
    await signInWithSeed(sdk, 24);
  });
  await waitFor(() => expect(state.publishedLeft).toBeTruthy());
  expect(state.publishedLeft).toBe(
    await sdk.userIdentities.createLink(APP_URL),
  );
});
