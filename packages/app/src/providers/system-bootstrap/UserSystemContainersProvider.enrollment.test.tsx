import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  findUserSystemContainer,
  type UserSystemContainer,
} from "@tearleads/app-domain/stores/systemContainers";
import type { EngineClientCommandResult } from "@tearleads/client-sdk";
import { deriveOrganizationTrashSystemSlot } from "@tearleads/crypto";
import { cleanup, render, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { createFakeEngineClient } from "../../../test/helpers/fakeEngineClient";
import * as UseIdentityEngineClient from "../engine/useIdentityEngineClient";
import * as AppHostConfigProvider from "../host/AppHostConfigProvider";
import * as TearleadsProvider from "../sdk/TearleadsProvider";
import {
  UserSystemContainersProvider,
  useUserSystemContainers,
} from "./UserSystemContainersProvider";

const CONTACTS_V2_SLOT =
  "sys_v1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as UserSystemContainer["systemSlot"];

afterEach(() => {
  cleanup();
  mock.restore();
});

test("seedless paired install resolves Contacts v2 and Trash from engine enrollment while unauthenticated", async () => {
  const orgId = "33333333-3333-4333-8333-333333333333";
  const { client } = createFakeEngineClient({
    dispatch: async (command) => {
      if (command.method === "getDeviceEnrollment") {
        return {
          enrollment: {
            chainStateHash: "hash-1",
            chainVersion: 1,
            contactsSystemSlotV2: CONTACTS_V2_SLOT,
            deviceId: "dev-android",
            identityTrustDomain: command.identityTrustDomain,
            keyEpochCount: 1,
            status: "enrolled",
            updatedAt: "2026-12-29T00:00:00Z",
            userId: "user-1",
          },
          kind: "deviceEnrollment",
        } as unknown as EngineClientCommandResult;
      }
      throw new Error(`unexpected command: ${command.method}`);
    },
  });
  spyOn(UseIdentityEngineClient, "useIdentityEngineClient").mockReturnValue(
    client,
  );
  spyOn(AppHostConfigProvider, "useOptionalAppHostConfig").mockReturnValue({
    apiBaseUrl: "https://api.test",
  } as ReturnType<typeof AppHostConfigProvider.useOptionalAppHostConfig>);
  spyOn(TearleadsProvider, "useTearleadsRuntime").mockReturnValue({
    auth: { isAuthenticated: false, organizationId: orgId, userId: null },
    crypto: {
      signingFingerprint: "paired-fingerprint",
      signingKeyPair: null,
      userEncryptionSecretKeys: undefined,
    },
    state: { containerId: "root-1", documentContainerId: "root-1" },
  } as unknown as ReturnType<typeof TearleadsProvider.useTearleadsRuntime>);
  spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
    logError: () => undefined,
  } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>);

  let latest: ReadonlyArray<UserSystemContainer> = [];
  function Probe() {
    const value = useUserSystemContainers();
    useEffect(() => {
      latest = value;
    }, [value]);
    return null;
  }

  render(
    <UserSystemContainersProvider>
      <Probe />
    </UserSystemContainersProvider>,
  );

  await waitFor(() => {
    expect(findUserSystemContainer(latest, "contacts")?.systemSlot).toBe(
      CONTACTS_V2_SLOT,
    );
  });
  expect(findUserSystemContainer(latest, "trash")?.systemSlot).toBe(
    deriveOrganizationTrashSystemSlot(orgId),
  );
});

test("does not flash empty system containers when documentContainerId arrives after organizationId is known", async () => {
  const orgId = "44444444-4444-4444-8444-444444444444";
  const { client } = createFakeEngineClient({
    dispatch: async (command) => {
      if (command.method === "getDeviceEnrollment") {
        return {
          enrollment: {
            chainStateHash: "hash-1",
            chainVersion: 1,
            contactsSystemSlotV2: CONTACTS_V2_SLOT,
            deviceId: "dev-android",
            identityTrustDomain: command.identityTrustDomain,
            keyEpochCount: 1,
            status: "enrolled",
            updatedAt: "2026-12-29T00:00:00Z",
            userId: "user-1",
          },
          kind: "deviceEnrollment",
        } as unknown as EngineClientCommandResult;
      }
      throw new Error(`unexpected command: ${command.method}`);
    },
  });
  spyOn(UseIdentityEngineClient, "useIdentityEngineClient").mockReturnValue(
    client,
  );
  spyOn(AppHostConfigProvider, "useOptionalAppHostConfig").mockReturnValue({
    apiBaseUrl: "https://api.test",
  } as ReturnType<typeof AppHostConfigProvider.useOptionalAppHostConfig>);

  let documentContainerId: string | null = null;
  spyOn(TearleadsProvider, "useTearleadsRuntime").mockImplementation(
    () =>
      ({
        auth: {
          isAuthenticated: true,
          organizationId: orgId,
          userId: "user-1",
        },
        crypto: {
          signingFingerprint: "paired-fingerprint",
          signingKeyPair: null,
          userEncryptionSecretKeys: undefined,
        },
        state: {
          containerId: documentContainerId,
          documentContainerId,
        },
      }) as unknown as ReturnType<typeof TearleadsProvider.useTearleadsRuntime>,
  );
  spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
    logError: () => undefined,
  } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>);

  const seen: Array<ReadonlyArray<UserSystemContainer>> = [];
  function Probe() {
    const value = useUserSystemContainers();
    useEffect(() => {
      seen.push(value);
    }, [value]);
    return null;
  }

  function Harness({ tick }: { readonly tick: number }) {
    return (
      <UserSystemContainersProvider>
        <output>{tick}</output>
        <Probe />
      </UserSystemContainersProvider>
    );
  }

  const view = render(<Harness tick={0} />);
  await waitFor(() => {
    expect(
      findUserSystemContainer(seen.at(-1) ?? [], "contacts")?.systemSlot,
    ).toBe(CONTACTS_V2_SLOT);
  });
  const settledValue = seen.at(-1);
  seen.length = 0;

  documentContainerId = "root-1";
  view.rerender(<Harness tick={1} />);
  expect(seen).toEqual([]);
  expect(settledValue).toBeDefined();
});
