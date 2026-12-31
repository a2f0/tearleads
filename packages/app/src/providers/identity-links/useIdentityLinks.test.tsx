import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { Tearleads } from "@tearleads/client-sdk";
import {
  decodeIdentityLink,
  generateKemSeedAndKeyPair,
  generateSigningKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { act, render, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import {
  cleanupIdentityManagerTestEnvironment,
  createIdentityManagerHostConfig,
  IdentityManagerTestRuntime,
  TestWebSocket,
} from "../../../test/helpers/identity/identityManagerTestRuntime";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  resetMockServer,
} from "../../../test/helpers/msw/server";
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

const originalWebSocket = globalThis.WebSocket;

beforeEach(() => {
  Reflect.set(globalThis, "WebSocket", TestWebSocket);
});

afterEach(async () => {
  await cleanupIdentityManagerTestEnvironment();
  await resetMockServer();
  Reflect.set(globalThis, "WebSocket", originalWebSocket);
}, MOCK_SERVER_RESET_TIMEOUT_MS);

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
    tearleads: Tearleads | null;
  } = { createLink: null, engineReady: false, tearleads: null };

  function Probe() {
    const links = useIdentityLinks();
    const client = useIdentityEngineClient();
    state.createLink = links.createLink;
    state.engineReady = client !== null;
    return null;
  }

  render(
    <IdentityManagerTestRuntime
      hostConfig={createPathApiHostConfig()}
      onTearleadsReady={(sdk) => {
        state.tearleads = sdk;
      }}
    >
      <Probe />
    </IdentityManagerTestRuntime>,
  );

  await waitFor(() => expect(state.tearleads).not.toBeNull());
  const sdk = state.tearleads;
  if (!sdk || !state.createLink) {
    throw new Error("Expected initialized runtime and createLink callback.");
  }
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
    tearleads: Tearleads | null;
  } = { engineReady: false, publishedLeft: null, tearleads: null };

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

  render(
    <DualPaneProvider peerUserIdsEnabled>
      <PaneSideProvider side="left">
        <IdentityManagerTestRuntime
          hostConfig={hostConfig}
          onTearleadsReady={(sdk) => {
            state.tearleads = sdk;
          }}
        >
          <Publisher />
        </IdentityManagerTestRuntime>
      </PaneSideProvider>
    </DualPaneProvider>,
  );

  await waitFor(() => expect(state.tearleads).not.toBeNull());
  const sdk = state.tearleads;
  if (!sdk) throw new Error("Expected initialized Tearleads runtime.");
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
