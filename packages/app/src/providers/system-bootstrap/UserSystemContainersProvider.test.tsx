import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { useEffect } from "react";
import * as SystemContainers from "../../stores/systemContainers";
import * as TearleadsProvider from "../sdk/TearleadsProvider";
import {
  UserSystemContainersProvider,
  useUserSystemContainers,
} from "./UserSystemContainersProvider";

afterEach(() => {
  cleanup();
  mock.restore();
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

test("derives user system containers once per identity and organization for all consumers", async () => {
  const firstKey = new Uint8Array([1]);
  const secondKey = new Uint8Array([2]);
  let signingPublicKey = firstKey;
  let organizationId = "first-org";
  const pendingByKey = new Map<
    Uint8Array,
    Deferred<ReadonlyArray<SystemContainers.UserSystemContainer>>
  >();
  const derive = spyOn(
    SystemContainers,
    "deriveUserSystemContainers",
  ).mockImplementation(({ signingPublicKey: key }) => {
    const pending =
      deferred<ReadonlyArray<SystemContainers.UserSystemContainer>>();
    if (key) pendingByKey.set(key, pending);
    return pending.promise;
  });
  spyOn(TearleadsProvider, "useTearleadsRuntime").mockImplementation(
    () =>
      ({
        state: { containerId: "root" },
        auth: { organizationId },
        crypto: { signingKeyPair: { signingPublicKey } },
      }) as ReturnType<typeof TearleadsProvider.useTearleadsRuntime>,
  );
  spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
    logError: () => undefined,
  } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>);
  const firstConsumerValues: Array<
    ReadonlyArray<SystemContainers.UserSystemContainer>
  > = [];
  const secondConsumerValues: Array<
    ReadonlyArray<SystemContainers.UserSystemContainer>
  > = [];
  const recordFirstConsumerValue = (
    value: ReadonlyArray<SystemContainers.UserSystemContainer>,
  ) => {
    firstConsumerValues.push(value);
  };
  const recordSecondConsumerValue = (
    value: ReadonlyArray<SystemContainers.UserSystemContainer>,
  ) => {
    secondConsumerValues.push(value);
  };

  function Probe({
    onValue,
  }: {
    onValue: (
      value: ReadonlyArray<SystemContainers.UserSystemContainer>,
    ) => void;
  }) {
    const value = useUserSystemContainers();
    useEffect(() => onValue(value), [onValue, value]);
    return null;
  }

  function Harness({ tick }: { tick: number }) {
    return (
      <UserSystemContainersProvider>
        <output>{tick}</output>
        <Probe onValue={recordFirstConsumerValue} />
        <Probe onValue={recordSecondConsumerValue} />
      </UserSystemContainersProvider>
    );
  }

  const view = render(<Harness tick={0} />);
  expect(derive).toHaveBeenCalledTimes(1);
  expect(firstConsumerValues[0]).toBe(secondConsumerValues[0]);

  const firstContainers: ReadonlyArray<SystemContainers.UserSystemContainer> = [
    {
      icon: null,
      kind: "contacts",
      name: "Contacts",
      provisionedAtOrganizationCreation: false,
      systemSlot:
        "sys_v1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as SystemContainers.UserSystemContainer["systemSlot"],
    },
  ];
  await act(async () => pendingByKey.get(firstKey)?.resolve(firstContainers));
  expect(firstConsumerValues.at(-1)).toBe(firstContainers);
  expect(secondConsumerValues.at(-1)).toBe(firstContainers);

  signingPublicKey = secondKey;
  view.rerender(<Harness tick={1} />);
  expect(derive).toHaveBeenCalledTimes(2);
  expect(firstConsumerValues.at(-1)).toEqual([]);

  const secondContainers: ReadonlyArray<SystemContainers.UserSystemContainer> =
    [
      {
        icon: null,
        kind: "trash",
        name: "Trash",
        provisionedAtOrganizationCreation: true,
        systemSlot:
          "sys_v1_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as SystemContainers.UserSystemContainer["systemSlot"],
      },
    ];
  await act(async () => pendingByKey.get(secondKey)?.resolve(secondContainers));
  expect(firstConsumerValues.at(-1)).toBe(secondContainers);
  expect(secondConsumerValues.at(-1)).toBe(secondContainers);
  organizationId = "second-org";
  view.rerender(<Harness tick={2} />);
  expect(derive).toHaveBeenCalledTimes(3);
  expect(derive.mock.lastCall?.[0].organizationId).toBe(organizationId);
  expect(secondConsumerValues.at(-1)).toEqual([]);
});

test("derives both Contacts and Trash slots for seedless device-backed identities", async () => {
  const signingPublicKey = new Uint8Array(32).fill(9);
  const containers = await SystemContainers.deriveUserSystemContainers({
    organizationId: "11111111-1111-4111-8111-111111111111",
    rootContainerId: null,
    signingPublicKey,
  });
  expect(containers.map((item) => item.kind)).toEqual(["contacts", "trash"]);
});
